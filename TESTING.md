# ITS-G5 Explorer verification

## Reproduce

Standalone tests use Python 3.12 and pytest.

```sh
uv run --python 3.12 --with pytest --with 'pycrate==0.8.1' --with 'paho-mqtt==2.1.0' python -m pytest -q
npm --prefix frontend ci
npm --prefix frontend exec -- playwright install chromium
npm --prefix frontend run build
npm --prefix frontend test
```

Run the isolated Docker acceptance tests from the repository root. The lab binds Home Assistant at loopback port 18123 and MQTT at loopback port 11883. Environment variables `ITS_G5_HA_PORT` and `ITS_G5_MQTT_PORT` can override the host ports. The project keeps its own config volume and creates disposable local HA accounts. The default application topic pattern is `its/+/packet` and the lab publishes under `lab/its/+/packet`.

```sh
tools/run_lab.sh
docker compose -p its-g5-lab -f compose.lab.yaml exec -T ha python /lab/tests/lab_benchmark.py
docker compose -p its-g5-lab -f compose.lab.yaml exec -T ha python /lab/tests/lab_benchmark.py --native
docker compose -p its-g5-lab -f compose.lab.yaml exec -T ha python /lab/tests/lab_benchmark.py --trails
docker run --rm --volume "$PWD:/github/workspace:ro" ghcr.io/home-assistant/hassfest
```

The smoke harness leaves the lab up. Use `docker compose -p its-g5-lab -f compose.lab.yaml stop` to stop it while preserving the lab archive. Use the existing fixture publisher to add more synthetic traffic.

```sh
uv run --with 'pycrate==0.8.1' --with 'paho-mqtt==2.1.0' python tools/publish_fixtures.py --host 127.0.0.1 --port 11883
```

For browser acceptance, run the smoke test first, then enable browser onboarding for the disposable lab and run the live browser case. The lab enables Recorder for geolocation entities so the native map can use Home Assistant’s normal frontend services.

```sh
tools/enable_lab_browser.sh
node tests/lab_browser.mjs
```

Playwright also accepts a locally installed Chromium via `PLAYWRIGHT_CHROMIUM_EXECUTABLE`. The browser case follows a derived SPATEM marker to its MAPEM source, checks the packet drawer and other tabs, and compares a mobile download to the original MQTT bytes. It checks the standard Map strategy, a plain ITS-G5 source card, and a dark-mode native Map card using `label_mode: icon`. The latter captures the rendered roadside, intersection and roadworks icons in `native-map.png`. The Explorer check opens a paired marker and its Intersection Explorer dialog. The browser case uses temporary dashboard configurations and the `native-fixtures/its/+/packet` topic on the disposable broker. It removes its temporary dashboards, disables sharing and restores the lab topic at the end.

Browser test captures go to `frontend/test-results/lab/` by default. The README desktop screenshot shows real V2X2MAP traffic around Brno, including CAMs with the capture-trailer diagnostic. The native map and mobile examples use synthetic traffic in Prague. [Map data © OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

[Desktop map](docs/screenshots/desktop-map.png) · [Mobile map](docs/screenshots/mobile-map.png) · [Mobile packet inspector](docs/screenshots/mobile-packet.png) · [Home Assistant Map](docs/screenshots/native-map.png)

## Environments exercised

- Docker Desktop 4.103.0 with Docker Engine 29.10.2. The x86-64 lab had 16 logical CPUs and about 29.38 GiB available to Docker.
- Home Assistant Container 2026.12.4, Python 3.14.10, SQLite 3.53.4, pycrate 0.8.1 and Mosquitto 2.0.23. The end-to-end subscription used Home Assistant MQTT, with the binary payload supplied to the integration unchanged.
- Under ARM64 emulation, the matching Home Assistant image installed pycrate 0.8.1 and decoded the synthetic suite with the same classifications. The x86-64 Docker and browser measurements do not establish Raspberry Pi performance.
- TShark 4.6.9 independently opened the PCAP generated through the Home Assistant download API. It agreed on all nine included ITS message IDs and station IDs. The smoke test also checked the exact PCAP frame bytes and reception timestamp for an inspected CAM.
- The map upgrade passed 44 Python tests and 15 Playwright tests. The browser suite exercised 360 and 390 CSS-pixel widths, narrow landscape, HA light and dark themes, keyboard and touch gestures, repeated map mounts and blocked or delayed device location.
- In the live Docker browser run, the 1440 × 1000 map was ready 939 ms after login and the 390 × 844 inspector was ready 342 ms after navigation. These numbers include the local Home Assistant frontend and exclude waiting for all street tiles.
- Smoke tests passed in both an established lab and a fresh Home Assistant 2026.12.4 configuration. The archive migration adds bounded DENM action cutoffs and preserves existing packets and their original bytes.

## Docker throughput sample

A local publisher sent identical synthetic CAM frames for approximately five seconds per rate. The client polled the authenticated message list every 200 ms. Visibility lag includes the polling interval and is an upper bound on when a packet was queryable.

| Target packets/s | Committed | Dropped | List round-trip p95 | Maximum first visibility lag | Peak sampled pending rows | SQLite and WAL growth |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 5 | 0 | 3.57 ms | 448 ms | 1 | 78,280 bytes |
| 10 | 50 | 0 | 5.93 ms | 452 ms | 2 | 918,760 bytes |
| 50 | 250 | 0 | 31.92 ms | 461 ms | 12 | 3,135,104 bytes |

A separate 30-second run at 50 packets/s committed all 1,500 frames with zero drops. The list round-trip p95 was 42.63 ms, the maximum time to first query visibility was 536 ms, and the ingestion queue reached 14 records. The SQLite main file measured 2,109,440 bytes at the end of the run.

The Home Assistant container used about 395 MiB during local testing, including Home Assistant itself. WAL growth reflects checkpoint timing and is distinct from long-term archive growth.

### Map upgrade comparison

The same five-second synthetic CAM workload was run before and after the map upgrade. Both runs committed every frame. The upgraded run also queried the latest map layer on every poll.

| Target packets/s | Committed in each run | Before list p95 | After list p95 | After map p95 |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 5 | 2.71 ms | 1.87 ms | 5.67 ms |
| 10 | 50 | 3.43 ms | 3.50 ms | 6.05 ms |
| 50 | 250 | 7.80 ms | 6.84 ms | 5.73 ms |

Two ten-second bursts of 500 identical synthetic roadside-unit frames each committed all 500 with zero drops. With sharing off, list and map p95 were 11.66 ms and 8.44 ms. With sharing enabled, they were 13.71 ms and 7.50 ms, and Home Assistant recorded one geolocation state change for one marker. The lab container used 348 MiB after the tests, including Home Assistant and Recorder. These short runs describe local x86-64 Docker behavior.

### CAM trails comparison

On Docker Engine 29.1.3 inside WSL, the lab paired Latest viewport queries with CAM trails off and on while replaying moving synthetic CAMs for approximately five seconds per rate. It committed all 305 packets across the three runs. JSON sizes are the maximum observed compact response sizes before transport compression. The enabled query ran after the disabled query in each pair.

| Target packets/s | Senders | Map p95 off | Map p95 on | Max JSON off | Max JSON on |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 6.35 ms | 4.00 ms | 600 B | 829 B |
| 10 | 10 | 6.17 ms | 7.53 ms | 5,271 B | 7,238 B |
| 50 | 20 | 7.10 ms | 8.02 ms | 10,461 B | 17,898 B |

The trail lookup uses the existing station/time index. The test suite verifies that disabled, unbounded and extent-only requests skip trail queries. The archive upgrade test opens a real version-5 database, refreshes older captures across a restart and checks packet IDs, bytes, receive times and receiver counts. The Docker smoke test checks moving CAMs in both map modes, positionless CAM inspection and DENM cancellation. The browser suite verifies summary labels, removable trails, antimeridian rendering and delayed replies. This change passed 70 Python tests and 22 browser tests.

## Coverage

| Area | Evidence |
| --- | --- |
| Configuration and receive | Setup errors for missing MQTT and overlapping topics, two receiver IDs, retained status, ignored retained packet replay, original frame bytes with embedded zeros and invalid UTF-8. |
| Archive | Exact duplicate BLOBs survive reopening and HA restart. An original packet and its ID also survived a forced container stop. Live reception also resumed after a broker restart. Cursor pagination, grouped counts, station queries, explicit deletion, deletion preview cutoff, retention, migrations, backup snapshot, low-space pause and read continuity covered. |
| Decoder | Synthetic CAM, DENM, MAPEM, SPATEM, SREM and SSEM using protocol version 2. Includes both signer identifier forms, an encrypted envelope, absent plaintext, malformed and unsupported records, reserved values, field path and unit assertions, and large integer values. Both signer forms remain unverified. |
| History and map | Latest and repeated observation queries, DENM action history, historical MAPEM attribution for SPATEM, fit across the antimeridian and beyond the first 500 results, late replies, and inspection with tiles disabled. |
| Map tiles | Authenticated same-origin requests for HA tiles, grid with zero tile requests, custom HTTPS requests without HA authorization, retry after failure, abort on provider change and blob URL disposal. |
| Native map | Disabled by default, verified with two synthetic receivers, two intersections per MAPEM, duplicate and cancelled hazards, stale replay suppression, receiver allowlists, expiry under a test clock, capped entities, deletion and reload. Regular users can see intentionally shared entities with Explorer set to administrators only. |
| Downloads | Single-packet original bytes and JSON, multi-packet IEEE 802.11 PCAP, single-use signed download URL, valid integer and bit-string representation, and unauthenticated access rejected. |
| Notifications and access | Manual local notification for a malformed packet, service call result reporting, disabled and filtered rule behavior, cooldowns and DENM suppression under a test clock, lab traffic excluded from automatic dispatch. Tested a regular user's sidebar, queries, subscriptions and downloads before and after read-only access was granted. Configuration, notifications and deletion require an administrator. Revoking access blocks new queries and pending downloads. |
| Packaging | Bundled panel, local HA brand images, clean setup from the extracted install ZIP in a separate HA Docker instance, and official hassfest with zero invalid integrations. |

Fixture bytes are generated by [tools/fixtures.py](tools/fixtures.py). They include fabricated outer headers, fixed test geometry and fabricated security field values. Coverage describes the exercised schemas and frames. Real receiver framing, additional ASN.1 revisions, OpenTrafficMap, Samsung S24 USB and VPN recovery, long-running Pi performance, real Companion delivery and installation through HACS remain to be verified.


### MAPEM and SPATEM replay

The archive tests cover stable pagination, receiver and intersection isolation, equal reception times, a layout revision change, conflicting publishers and loss of a source through deletion. The coordinate tests use independent WGS84 reference values. The phone browser fixture checks lane zoom, dialog focus, playback cursor states and return to the original viewport. The Docker smoke checks both websocket routes, reader access and revocation, original-byte export, JSON layout export, and a native hazard icon and label update at the same position.

A local Python 3.12 SQLite run with one two-intersection MAPEM and 2,999 SPATEM samples measured median latest-map query time of 30 ms with the dialog closed, producing 2.2 kB of compact JSON. With the dialog open, the selected two-lane layout was 1.1 kB and a full 60-second history took 54 ms across six pages, totaling 841 kB before websocket framing. SQLite used the existing packet-type/time and intersection reference indexes. These are warm synthetic measurements before serialization over the network. The lane geometry was verified against synthetic fixtures. Field alignment requires a corresponding raw MAPEM capture.

### Recorded SPATEM predictions

The timing vector covers a 9–15 second reported window and a likely change in 12 seconds. The tests exercise hour and year rollover, special marks, confidence, missing clocks, conflicting bounds, and phase preservation with signed frames and capture trailers. The schema-10 migration test interrupts refresh after one capture, reopens the archive, and compares packet IDs, receiver counts and the original PCAP. The Docker smoke test publishes through MQTT, reprocesses a retained report after restart, and checks for the same estimates and raw bytes. The browser cases exercise report stepping, gaps, original-packet return, and readable signal groups on a narrow phone. Timing validation uses synthetic packets. Real controller predictions remain unverified. [ETSI DSRC ASN.1](https://forge.etsi.org/rep/ITS/asn1/is_ts103301/-/blob/ce62f8b2ac762b5c73a34dc5b3f345911e0b351b/DSRC.asn) · [CAR 2 CAR SPAT/MAP requirements](https://www.car-2-car.org/fileadmin/documents/Basic_System_Profile/Release_1.5.3/C2CCC_RS_2077_SPATMAP_AutomotiveRequirements.pdf#page=27)

A warm local SQLite and JSON benchmark used 600 reports for one intersection at 10 reports/s, 15 groups per packet, and two pages of 500 and 100. Median time across the two reads rose from 17.66 ms with phase-only projections to 42.49 ms with predictions. Compact JSON increased from 489 kB to 1,275 kB for the first page and from 98 kB to 255 kB for the second page. These measurements include JSON encoding in Python and exclude the websocket and browser render.

### IVIM

The IVIM change passed 99 Python tests and 31 Playwright tests. Python coverage includes signed and malformed IVIM frames, original text, known and unfamiliar sign codes, map filtering and timestamp ordering, and archive upgrades from schemas 5 and 8. Retained unsupported-port captures are reprocessed once in background batches, with precedence for new captures. Playwright covers combined filters, grouping, pagination, exports, notification rule settings, mixed markers, keyboard and touch, and literal Unicode in the inspector.

The Docker lab publishes a synthetic sign and positionless cancellation over MQTT, then stages both retained rows with their pre-IVIM decode state and schema-8 index before restarting Home Assistant. The lab checks automatic reprocessing, unchanged packet IDs and original bytes, notification rule persistence, and absence of replay notifications. The live browser opens the reprocessed sign from Cluster observations and verifies the cancellation in Messages. IVIM coverage uses synthetic traffic. Real captures and wider sign catalogue coverage remain unverified. The speed sign mappings use the [UNECE Vienna Convention sign descriptions](https://unece.org/sites/default/files/2021-12/ECE-TRANS-WP1-2019-5-Rev1e_0.pdf#page=41), the [ISO 14823:2017 sign catalogue excerpt](https://standards.iteh.ai/catalog/standards/iso/6aaf5eca-685f-408f-b955-963bbb996a39/iso-14823-2017) and the [regulatory speed pictogram example](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=intcom%3AAres%282019%29153204).
