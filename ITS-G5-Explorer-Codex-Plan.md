# ITS-G5 Explorer • Codex implementation plan

**Product**  A read-only Home Assistant sidebar for traffic engineers to study live and historical ITS-G5 packets. A user should be able to select a location or station, find a signal request or other packet, and explore every decoded field in context. Educational use comes first. The evidence is the original received bytes.

**Instruction to Codex**  Build the project below in a new or designated Git repository. This document stands alone. Implement in small tested increments, report evidence and label limitations. No firmware or Android fork is assumed. Prepare a publishable repository without publishing it, sending real notifications or changing the owner's production systems as part of testing.

Follow the [subagent and handoff workflow](#subagents-and-session-handoffs) during implementation. Read the [implementation status](ITS-G5-Explorer-Status.md) when resuming work and update it at each milestone.

## 1. Product boundaries

- Target Home Assistant Container on a Raspberry Pi with a persistent writable configuration volume. Record the actual HA version, CPU architecture, RAM and storage in the test report when known. Do not assume a Pi model or performance level.
- Deliver one HACS custom integration containing a Python backend and a prebuilt responsive sidebar panel. Provide manual installation as a fallback. End users need Home Assistant and its existing MQTT integration. No separate collector, database server, Node-RED flow, Grafana, Postgres, InfluxDB, TShark, Node.js or cloud account at runtime.
- The owner's mobile path is ESP32-C5 over USB to Samsung S24 running V2X2MAP. The app publishes over the phone's OpenVPN connection to the owner's private broker, which has no MQTT credentials. Use only that private destination, turn off public forwarding, and enable every message type including unknown types where available. Do not configure a public fallback. Other users keep their existing HA MQTT security settings.
- Live delivery is best effort. No backfill on disconnection, durable send queue, journey replay, PCAP upload screen, built-in demo mode, binary viewer, signature verification or station tracking across identifier changes. Preserve original bytes for later analysis and provide downloads now.
- SQLite is the sole archive. Keep station details inside Explorer. Standard sensors support HA automation. Custom automation triggers can follow real use cases later.

## 2. Receiver contract and compatibility

Use one integration configuration entry covering multiple receivers. Subscribe through Home Assistant MQTT, with configurable packet and optional status topic patterns. Default to `its/+/packet` and `its/+/status`. Extract the receiver ID from the topic, keep its original value, and support friendly names. Allow an optional receiver list. Restrict topic matching and reject ambiguous overlapping subscriptions. Never subscribe to command channels.

For the V2X2MAP profile, one non-retained QoS 0 MQTT message carries one binary frame. In the target HA version verify the public MQTT subscription API and use `encoding=None` to receive bytes. Do not perform UTF-8 conversion, JSON parsing, Base64 conversion or normalization on ingress. A reused MQTT packet ID, station ID or identical payload must never suppress a reception. Exclude retained packet replays and report them separately. Handle retained online/offline status independently. A silent channel is not evidence that a receiver disconnected.

| Source | Evidence and delivery goal |
|---|---|
| V2X2MAP Android USB bridge | The reviewed implementation separates the 14-byte ITS5 serial header and publishes the frame payload after applying its type filter. The USB timestamp and phone GPS are absent from this payload. Store HA receive time and leave receiver coordinates empty. |
| V2X2MAP firmware direct MQTT | The reviewed firmware also publishes the captured buffer and length. Test separately if supported by the selected hardware and networking configuration. The S24 USB case uses the Android path. |
| OpenTrafficMap upstream | Compatibility target. Inspect the actual source revision or obtain a representative packet plus topic before claiming support. Check transport, framing, prefixes, timestamps, FCS, signed envelope completeness and broker configuration. Reuse the binary profile if the formats match. If needed, add a small adapter in this integration, preserving the original MQTT payload unchanged. |

If a source explicitly supplies a receiver timestamp, record its units, clock type and origin separately. Never treat a boot-relative time as UTC. Preserve explicit receiver coordinates only when provided by a source. No HA device tracker, phone GPS collection, guessed receiver position or additional mobile work. Clearly distinguish station, event, intersection and receiver positions.

Hardware acceptance must include connecting the installed app to the actual private listener, including plain TCP if applicable, with no public broker, screen locked, USB reconnection, VPN interruption and automatic resumption. Confirm new frames arrive after recovery without backlog. Check app filtering and compare captured frame bytes against MQTT if possible. Archive fidelity starts at the MQTT subscriber. Hardware may omit bytes before then.

## 3. What to build

Use provisional identifiers `ha-its-g5` for the repository and `its_g5` for the HA domain. Keep a single directory under `custom_components`. Place everything required at runtime in that directory. Suggested layout follows.

| Location | Responsibility |
|---|---|
| `custom_components/its_g5/` | Manifest, config and options flow, lifecycle, MQTT, archive, decoder, projections, sensor, notifications, panel registration, WebSocket handlers, translations and bundled assets |
| `frontend/` | TypeScript sidebar source, local mapping library, translations, tests and reproducible build |
| `tools/` | Development-only MQTT fixture publisher, fixture provenance and optional reference comparison |
| `tests/` | Decoder, database, integration, permissions, browser and upgrade tests |
| Repository root | README, HACS metadata, changelog, CI, packaging instructions, third-party notices and final license after review |

Use HA config flow for setup. Require working HA MQTT, offer topic defaults, receiver selection, retention, disk-space safeguards and optional notification settings. Surface a clear setup error if MQTT is unavailable. Use HA's persistent configuration path for data, for example `hass.config.path("its_g5", "archive.sqlite3")`. Keep the DB outside the component and the HA Recorder schema. Replacing the HA container or upgrading the component must preserve it. Document backup, restore and deliberate removal.

### Ingestion and archive

1. Timestamp each arrival in UTC with microsecond resolution, capture the immutable payload, topic and receiver, and enqueue promptly. Use a bounded in-memory queue, short batch commits and a serialized database writer off HA's event loop. Proposed initial limits are 100 records or 250 ms per commit, whichever comes first. Measure and tune. Drop on overload with a visible counter. No silent loss claims.
2. Commit raw data before decoding. Use SQLite transactions and one writer. Evaluate WAL on local storage with bounded reads, busy timeout and regular checkpoints. Handle read-only volumes and failed writes explicitly. Never block HA startup trying to decode the entire archive.
3. Decode committed rows in a bounded worker. Mark unsupported or malformed frames individually, preserving all originals. On restart resume local pending rows. This processes committed data only. It never requests retransmission. Maintain a decoder version so rows can be reprocessed later.
4. Save searchable metadata and significant locations. Build the full inspector tree on demand from the original BLOB. A small bounded cache keyed by packet ID and decoder version is sufficient. Avoid duplicating large decoded trees for every frame.
5. On reload or shutdown unsubscribe, stop new work, flush bounded batches, close database handles, cancel tasks and avoid duplicate registrations. Report recording state and dropped packets separately from sender connectivity.

| Logical table | Suggested columns |
|---|---|
| receivers | Immutable receiver key, display name, profile, first/last reception, last known reported status and time |
| packets | Unique non-reused integer ID, receiver key, topic, received UTC microseconds, optional capture time and provenance, original BLOB, byte length, framing/link type and validated offsets, decode state, error code, decoder version, protocol version, message ID, type, station ID, station type, security state, summary |
| locations | Packet ID, ordinal, location role, latitude, longitude, optional region and intersection IDs, direct or derived provenance, source packet reference if derived |
| Optional indexed identifiers | DENM action ID, signal request ID, intersection and signal group references when present. Preserve multiple values per packet where applicable. |

Use foreign keys and indexed time plus packet ID ordering. Index queries by receiver, station, message type and intersection. Use UTC for storage and HA local time for display. Prefer cursor pagination with a stable time and ID tie-breaker. Parameterize queries, cap page sizes and configure versioned migrations. Test IDs above signed 32-bit range. Never use a station ID as a permanent vehicle identity.

### Retention and storage warnings

Offer the owner a setup choice of a finite retention period or keep until manually deleted. Make the active policy visible and editable. Never silently shorten retention. Delete expired records in small batches including dependent data. Offer explicit, confirmed deletion by date range with an affected-row count.

Warn before free space becomes critical. Then pause recording, retain existing packets and leave read access available. Show the warning in Explorer and as one persistent HA notification per condition. Update the same notification instead of repeating it. No mobile push for storage. Document reserve thresholds, allow adjustment, test low-space handling with simulated disk metrics and resume safely after recovery. Distinguish dropped live packets during the pause from previously committed records. Use SQLite's online backup API or a clean shutdown for consistent backups.

## 4. Decoder and teaching features

Start with **pycrate 0.8.1** as an evaluated candidate. Validate dependency installation in the target HA Container on ARM64 and check the license of the exact distribution. A lab result is included below. Avoid adding runtime reference tools. Serialize access to mutable ASN.1 objects, copy results before reuse, and keep imports and expensive processing off the event loop.

Parse and bound each layer according to actual framing. Handle 802.11 MAC header variations, LLC/SNAP and GeoNetworking basic header. For secured messages parse the declared envelope via OER, preserve the signer identifier and signature, and follow the embedded plaintext only when available. Then parse GeoNetworking common and extended headers, BTP and the facilities message using protocol version, port and ITS PDU header checks. Do not rely on lab offsets, search for likely bytes or silently reinterpret unsupported extensions. Handle malformed lengths, truncated headers, unknown ports, encrypted content, unavailable fields and reserved values. Perform no cryptographic verification.

| First-release coverage | What a traffic engineer should be able to examine |
|---|---|
| CAM | Reported position, heading, speed, station type, confidence and all present containers |
| DENM | Action ID, cause and subcause, times, event position, validity, updates and termination |
| MAPEM | Intersection references, revisions, geometry, lanes, connections and signal groups |
| SPATEM | Intersection references, signal groups, movement states, timing and uncertainty |
| SREM | Requestor, request ID, priority request, inbound and outbound lanes, time and position when present |
| SSEM | Intersection, request references, lane associations, response status and timing |

Use the pycrate modules `ITS_CAM_2`, `ITS_DENM_3`, `ITS_IS` and `ITS_IEEE1609_2` as starting points. Test individual schema versions before advertising them. Project every decoded field, including optional and repeated structures, choices, bit strings with bit lengths, enumerations and octet strings. Preserve unknown extensions when available. Separate complete, partial, unsupported, malformed and pending states. Unsupported types remain searchable with whatever outer layers are available.

Give each field a stable path, original standard name, encoded value, readable interpretation, unit where applicable and a concise English explanation. Source conversions and sentinel meanings from the applicable standard version. Never convert “unavailable” to zero. Retain the encoded value beside scaled quantities. Clearly identify fields whose meaning is undocumented. Use a small versioned dictionary for explanations and a generic renderer so new fields are not dropped. Distinguish protocol dissection from human annotation coverage in the release report.

## 5. The Home Assistant experience

Use a single sidebar panel registered by the integration. Build for the Samsung S24 in portrait, HA Companion and desktop. English at launch. Externalize UI text and explanations for community translation. Keep protocol identifiers in their original notation. Support dark mode, keyboard navigation, touch targets, text equivalents for colors and a useful empty state.

| Tab | Required behavior |
|---|---|
| **Map** | Opening screen. Show an expandable message list underneath. Keep positionless packets in the list. Offer live and historical range selection. Default to the last valid reported position per station within the selected period, with age and receiver information. Provide a switch to spatially clustered observations across the period. Select a marker or cluster to explore related packets. |
| **Messages** | Live updates, pause scrolling, time range, search, receiver, type, station, security and decode-state filters. Group by receiver, station and message type by default. Display count, time span and latest summary. Expand or switch to individual packets. Do not combine unrelated unknown senders into an apparent station. Keep selection stable while packets arrive. |
| **Stations** | Observed identifiers, first/last seen, receiver, types, counts and reported positions in the chosen period. Tap to filter messages or open the map. No permanent identity inference. |
| **Settings** | Receiver names and inclusion, storage size, retention, disk warnings, archive management, recording state, decoder diagnostics and notification destinations/rules. Reuse HA config/options flow for shared settings. |

**Inspection flow.** Select any packet from any tab. Open a full-height detail sheet on mobile or a side panel on desktop. Show a short summary, receiver, timestamp source, coordinates if available, packet length, decode status and expandable protocol tree. Collapse security details by default, show all available security fields on expansion, and label signed data “Signed · unverified”. Distinguish unsigned, indeterminate and unsupported. Provide a direct link to open the packet by immutable ID and return to the same filtered list. A deleted packet link must show an expired-record message.

**Map semantics.** Distinguish reported station position, DENM event location and MAPEM intersection. Show infrastructure and event locations even if they are not station positions. Avoid treating the same station's separate intersections as one. For positionless messages such as SPATEM, link to a compatible MAPEM using region, intersection ID, observation time, revision and other available context. Mark derived coordinates, identify the MAPEM source and never borrow a later map in historical views without explicit explanation. Omit a marker if attribution is ambiguous. Never substitute HA home, phone position or zero coordinates. Limit results by viewport and time. Use a licensed and attributed tile provider with configurable source, explain external tile requests, and keep the list and inspector functional without tiles.

**Data access.** Use authenticated HA WebSocket commands for bounded queries, details, active filters, notification actions and live updates. Start with server-side admin checks for archive access and settings until an explicit access model is tested. Authorize the underlying operations, not just sidebar visibility. Never expose raw SQL, filesystem paths or arbitrary HA service calls. Coalesce UI updates, request data only while visible, avoid unbounded history loads and render received values as text. Use authenticated, size-limited downloads for larger exports.

**Export now.** Provide a single-packet download of the original MQTT bytes, decoded JSON with metadata and dissection status, and PCAP for compatible selections. Use the actual validated frame slice, correct link type and declared timestamp source. For mixed or unknown framing report limitations and offer the original bytes. Do not invent missing capture headers, FCS or exact radio timestamps. A raw hex viewer can come later.

## 6. Receiver sensors and notifications

Expose standard HA entities per receiver for reported connection status, packet count and last reception. Document counter scope and reset behavior. Coalesce updates so HA Recorder is not fed once per packet. Make connection state unknown when the source provides no reliable status. Keep all observed transmitters, vehicles and intersections in Explorer. Standard sensors remain available to user automations.

**Two ways to send packet notifications are required.**

1. **Manual.** Offer Send on every packet, including historical, unknown and malformed records. Preview the summary, choose an authorized HA notification destination and send once upon user action. A further intentional send is allowed. Report success or failure of the HA call accurately without claiming delivery to the device.
2. **Automatic.** Provide optional rules, initially disabled. Let an authorized user choose destination, message types, receiver, optional station and a cooldown. Show a preview and an explicit enable switch. Evaluate only newly received live packets, once after their first decode attempt. Do not generate automatic notifications from history browsing, reprocessing, test data, startup backlog or retained packets. Rate-limit by rule and destination so a busy road cannot generate bursts across senders. Offer a sensible adjustable default such as 60 seconds. Suppress repeated copies of the same DENM action within the cooldown. Keep suppressed receptions searchable and show suppression counts. Never queue stale alerts for later delivery.

Use existing HA notify targets. Support notify entities through `notify.send_message` and explicitly configured compatible HA Companion notify actions where available. Validate destinations server-side. No new mobile app or independent push service. Offer a persistent HA notification target for local use. Limit message size, escape untrusted text and omit raw bytes, sensitive locations and certificates from default previews. Include message type, reception time, receiver, station if present, short observation, unverified status and an authenticated packet link where supported. Notification failures must never interrupt storage. Packet notifications are informational. Keep low-storage warnings separate, persistent in HA and visible in Explorer, with no automatic phone push.

## 7. Implementation order and definition of done

1. **Make the decoder reproducible.** Verify pinning and imports in the target HA Python environment, collect versioned fixtures and document licensing. Reproduce the lab results below with a general frame parser. Build unit tests for field paths, units, sentinel values and unknown choices. Keep a version and extension coverage table.
2. **Prove persistence in HA.** Implement config flow, binary subscription, SQLite schema, lifecycle, migrations, retention, warning and pause behavior. Test two receivers, reload and restart. Confirm identical BLOBs even when decoding fails. Exercise the exact MQTT subscription under HA rather than relying on a standalone MQTT client.
3. **Deliver a working vertical slice.** Publish a CAM and a MAPEM from the developer utility. Select a map marker, open its grouped row, inspect individual fields and download original bytes. Complete the other four priority types, including intersection association, historical querying and all exports.
4. **Complete daily use.** Add sensors, both notification modes, settings and translated text infrastructure. Exercise the mobile and desktop workflow, unknown frames, no coordinates, absent map tiles, no notify target, changed permissions, deleted records and unavailable MQTT.
5. **Package and document.** Run backend and browser CI, HACS validation and applicable HA manifest checks. Build the JS bundle in CI and include it in the installable component. Test installation from a clean HACS custom repository build and manual copy into `config/custom_components/its_g5`, restart, config flow, upgrade, backup and restore. Verify no runtime dependencies outside the container except normal HA MQTT, explicitly configured notification targets and optional map tiles.
6. **Report actual compatibility.** Provide exact test versions, coverage matrix, screenshots, reproducible commands, measured sustained rate, drop count, UI latency, memory and disk growth. Separate verified software behavior from untested hardware behavior. Publish only after owner action and licensing review.

### Subagents and session handoffs

Spawn subagents for work that can proceed independently and has a clear deliverable. Use the existing implementation order to decide when each assignment is ready.

| Steps | Work to delegate | Coordination |
|---|---|---|
| 1–2 | Give one agent the decoder and fixture verification. Give another the archive, migrations and retention tests. | Agree on the raw reception record and decoder result interface first. The primary agent owns HA configuration, MQTT lifecycle and integration of both pieces. |
| 3–4 | Give a frontend agent the sidebar and browser tests once the first WebSocket and download contracts are agreed. Delegate receiver sensors and notifications as a separate task once the lifecycle and first-decode interfaces are stable. | Share command shapes and test fixtures before edits begin. The primary agent owns the API and verifies the packet workflow end to end. |
| 5–6 | Delegate packaging and installation checks, and run independent acceptance or compatibility checks where the build and test environment are ready. | Assign separate files or read-only checks. The primary agent reruns the integrated checks and assembles the release report. |

For each assignment, pass the relevant plan sections, file ownership, agreed interfaces, acceptance checks and expected output. Assign one owner per file, avoid concurrent edits to shared contracts and coordinate any contract change before it lands. Keep tightly coupled edits and short follow-ups with the current owner. Ask each agent to return changed paths, test commands and results, decisions, and blockers in a brief handoff.

The primary agent maintains [ITS-G5-Explorer-Status.md](ITS-G5-Explorer-Status.md) as the durable checkpoint. Update it after each milestone, when collecting an agent handoff, and before pausing or ending a session. Keep it short and current. Record completed work and key paths, decisions and interface changes, tests run and their outcomes, outstanding checks and blockers, and the next concrete task. Include active assignments and branch or worktree references when applicable. Link to evidence and omit credentials, private broker addresses and sensitive captures. On resumption, read the checkpoint and verify it against the current files and Git state before assigning or repeating work.

### Hardware-free test requirements

Use an isolated Mosquitto instance and disposable HA Container with a mounted config volume for development only. Include a small CLI that publishes one binary frame per non-retained QoS 0 message under `lab/its/<receiver>/packet`. Set the test HA instance to `lab/its/+/packet`. Its default production subscription must not match lab traffic. No PCAP importer or demo mode in the integration. Use fake notification destinations for all tests.

| Test | Acceptance criterion |
|---|---|
| Archive | Two receivers, all six types, two signer forms, embedded zeros, duplicate, malformed and unknown frames. Exact byte equality after closing and reopening SQLite. Check original downloads against inputs, including duplicate receptions. |
| Decoder | Compare each priority type and selected deep fields to independent references. Exercise truncated, encrypted, unsupported and ambiguous inputs. Verify that every decoded child appears in the tree. Never label signatures verified. |
| Map and history | Test both map modes, time boundaries, matched and unmatched SPATEM, repeated station IDs, unknown senders, stable pagination, grouped counts and original individual rows. Browse old data while new frames arrive. |
| PCAP and JSON | Reopen PCAP independently with Wireshark or TShark and compare frame bytes, timestamp provenance and classification. Check exact large integers, choices and bit lengths in JSON. |
| Notifications | Manual send of historical and malformed packets. Automatic rules off by default. Check filters, repeated-message suppression, cooldown expiry, restart, disabled rules, no historical replay, inaccessible destinations, notify failures and permission denial. |
| Resilience | Simulate full disk, retention, queue overflow, malformed input, database error, broker loss, HA reload and unexpected stop. Check committed rows survive, warning updates are bounded, live ingestion resumes and duplicate listeners never appear. |
| Performance | Start with 1, 10 and 50 packets/s on representative hardware. Record sustained rates, queue depth, commit lag and UI responsiveness. Do not promise capacity based on the small lab test. |

## 8. Feasibility evidence and references

A disposable x86-64 lab used Python 3.12, pycrate 0.8.1, a loopback Mosquitto broker, two simulated receiver topics, SQLite and TShark 4.4.19. Ten binary payloads were published and read back exactly after closing and reopening SQLite. Nine valid examples comprised four CAM deliveries including a repeated signed frame, plus DENM, MAPEM, SPATEM, SREM and SSEM. One malformed record was retained. Pycrate decoded each valid facilities PDU and re-encoded it identically. TShark independently agreed on the message types and station IDs. Two distinct secured CAM envelopes exposed a signer digest and a full certificate respectively. No signatures were verified.

The lab used synthetic outer headers, fixed offsets restricted to those fixtures and a synthetic SSEM. It was not a production parser, an HA installation, UI test, notification test, ARM benchmark, VPN test or radio capture. No conclusion about all standard revisions or actual receiver completeness follows from it.

### Reproducing the fixture set

- Use [C-ITS-Parser test vectors](https://github.com/consider-it/C-ITS-Parser/blob/74c614d900d781a67417d5fdf7ef5865628ea6e6/tests/lib_test.rs) for CAM, DENM, MAPEM, SPATEM and SREM_PRE_OCIT. Use the first two encoded secured messages from [Vanetza test vectors](https://github.com/riebl/vanetza/blob/6aabc601b2ddf453b49c1adf2b4835c5302e245f/vanetza/security/tests/secured_message_v3.cpp). Review rights before copying fixtures into a public repository.
- Synthetic SSEM UPER hex is `020a000030160908800060006138a0000050`. Expect message ID 10, station 12310, region 3, intersection 2501 and lane 1. Obtain at least one independent SSEM example before broad compatibility claims.
- For this lab only, prefix with the 802.11 QoS and LLC/SNAP bytes `88000000 ffffffffffff 020000000001 ffffffffffff 0000 0000 aaaa030000008947`. For signed fixtures append `12000501` then the complete secured envelope. For unsigned fixtures append `11000501 20500200`, a big-endian two-byte length of facilities PDU plus four, `0100`, 28 zero bytes, the big-endian two-byte destination port, two zero bytes and the facilities PDU. Ports used were 2001 CAM, 2002 DENM, 2003 MAPEM, 2004 SPATEM, 2007 SREM, 2008 SSEM. Add one duplicate signed payload and `00ff00626164` as a malformed case. Always distinguish generated outer headers from genuine captures.

### Source and license checklist

- [V2X2MAP](https://github.com/pit711/v2x2map) • [firmware publisher](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/firmware/main/mqtt.c) • [Android frame reader](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/FrameReader.kt) • [filter and forwarding](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/MainActivity.kt) • [Android MQTT bridge](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/MqttBridge.kt) • [upstream compatibility target](https://codeberg.org/opentrafficmap/its-g5-receiver-firmware).
- [Pycrate distribution](https://pypi.org/project/pycrate/0.8.1/) and [source](https://github.com/pycrate-org/pycrate). The project declares LGPL 2.1 terms. Review the specific distribution, included ASN.1 modules, generated code, standards explanations, mapping assets, notifications and sample-data redistribution independently. Prefer original explanations, documented references and synthetic examples. Leave the repository license undecided until this review. Do not copy MeshCore source or visual assets.
- [HA MQTT](https://www.home-assistant.io/integrations/mqtt/) • [MQTT client source](https://github.com/home-assistant/core/blob/dev/homeassistant/components/mqtt/client.py) • [nonblocking integration code](https://developers.home-assistant.io/docs/asyncio_blocking_operations/) • [WebSocket commands](https://developers.home-assistant.io/docs/frontend/extending/websocket-api/) • [notify](https://www.home-assistant.io/integrations/notify/) • [persistent notifications](https://www.home-assistant.io/integrations/persistent_notification/) • [HACS packaging](https://www.hacs.xyz/docs/publish/integration/).
- Design references only • [MeshCore HA](https://github.com/meshcore-dev/meshcore-ha) and [MeshCore Chat](https://github.com/mwolter805/meshcore-ha-chat). Keep the same ease of installation and exploration while implementing an original packet-focused interface.
