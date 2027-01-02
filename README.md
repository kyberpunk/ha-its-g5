# ITS-G5 Explorer

Inspect live and archived ITS-G5 traffic from vehicles and roadside infrastructure in Home Assistant.

![ITS-G5 Explorer in dark mode showing vehicle and roadside-unit markers near Brno, a selected DENM event and the packet drawer](docs/screenshots/desktop-map.png)

*Real V2X2MAP traffic near Brno, Czechia. [Map data © OpenStreetMap contributors](https://www.openstreetmap.org/copyright).*

## Introduction and acknowledgements

The project is for traffic engineers and anyone learning cooperative intelligent transport systems (C-ITS). Use it to see what a receiver picked up near an intersection, inspect a signal-priority request or response, and trace decoded fields back to the original packet bytes.

ITS-G5 Explorer is a standalone Home Assistant integration designed for the V2X2MAP receiver ecosystem. Thanks to OpenTrafficMap for the original ESP32-C5 receiver firmware, and to V2X2MAP for adapting that firmware for mobile use and providing the Android app that forwards packets over MQTT. [OpenTrafficMap receiver firmware](https://codeberg.org/opentrafficmap/its-g5-receiver-firmware) · [V2X2MAP](https://github.com/pit711/v2x2map)

**Alpha release.** The code was written by GPT.

## How it works

1. Vehicles and roadside units broadcast ITS-G5 messages over 5.9 GHz IEEE 802.11p. An ESP32-C5 running compatible receiver firmware captures nearby frames.
2. The ESP32-C5 sends the captured frames over USB to an Android phone in USB-OTG host mode. V2X2MAP forwards the frame bytes for the message types you enable.
3. An MQTT broker delivers those packets to Home Assistant. The phone can reach a broker on its local network or use a VPN to reach a private broker remotely.
4. ITS-G5 Explorer subscribes through Home Assistant’s MQTT integration and saves the original frame bytes to SQLite before decoding supported messages locally. Explorer reads that archive for its map, message history and packet inspector. Optional Home Assistant Map locations use the same decoded records and archive.

## Architecture diagram

![ESP32-C5 sends ITS-G5 frames to V2X2MAP over USB. MQTT delivers them to Home Assistant for local archiving and decoding. Authorized users inspect packets in Explorer, and administrators can share selected locations on the Home Assistant Map.](docs/images/architecture.svg)

[Open the full-size architecture diagram](docs/images/architecture.svg)

## Which map should I use?

| | ITS-G5 Explorer | Home Assistant Map |
| --- | --- | --- |
| Use it to | Investigate observations on a Leaflet map, including repeated receptions and historical periods | See selected current ITS-G5 locations alongside other Home Assistant locations |
| Locations | Reported station and event positions, intersection reference points and positions attributable to earlier geometry | Shared roadside units, intersections and active reported hazards, with mobile stations as a separate opt-in |
| Packet access | Authorized Explorer users can inspect and export original packets, including packets without coordinates | Home Assistant shows entity details to users with access. Use Explorer for packet inspection. |
| Availability | Included with the Explorer sidebar. Historical observations remain available for the configured archive retention period. | Sharing starts off. Markers disappear as their location records expire or sharing is turned off. |

You can use Explorer and the receiver sensors with location sharing off.

## Prerequisites

Radio reception requires a physical receiver. The Home Assistant integration starts at MQTT. For the mobile USB setup shown above, you’ll need the following components.

- An **ESP32-C5 receiver board** running compatible ITS-G5 firmware. V2X2MAP documents the Waveshare ESP32-C5-WIFI6-KIT for this setup. [V2X2MAP hardware guide](https://github.com/pit711/v2x2map#hardware)
- An **Android phone with USB-OTG**, the V2X2MAP Android app with MQTT forwarding support, and a USB data cable or OTG adapter that connects the phone to the board. [V2X2MAP installation guide](https://github.com/pit711/v2x2map#install)
- An **MQTT broker** reachable from both the phone and Home Assistant. Set up a VPN route if the phone needs remote access to a private broker. [Home Assistant MQTT broker setup](https://www.home-assistant.io/integrations/mqtt/#setting-up-a-broker)
- **Home Assistant** with its MQTT integration connected to that broker and a persistent, writable configuration directory. The current target is Home Assistant Container 2026.12. [Tested versions and setups](TESTING.md#environments-exercised)

## Getting started

1. **Prepare the receiver.** Identify your board and the USB port to use for data. [V2X2MAP hardware guide](https://github.com/pit711/v2x2map#hardware)
2. **Flash the firmware.** Follow the instructions for your ESP32-C5 board and select ITS-G5 operation. [V2X2MAP firmware flashing instructions](https://github.com/pit711/v2x2map#install)
3. **Connect the phone.** Install V2X2MAP, connect the board over USB-OTG, and grant USB access if Android prompts. Check that the app shows receptions when a transmitter is in range. [V2X2MAP Android build instructions](https://github.com/pit711/v2x2map#manual-build-from-source)
4. **Configure MQTT in V2X2MAP.** Enable forwarding, set a node ID such as `mobile01`, enter your broker address, and select the message types you want to collect. For a private archive, keep your private broker as the sole forwarding destination. The reviewed Android MQTT bridge opens connections without broker credentials, so use a compatible listener on a private network or VPN. [V2X2MAP MQTT bridge source](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/MqttBridge.kt)
5. **Set up ITS-G5 Explorer.** Connect Home Assistant MQTT to the same broker, install Explorer below, and start its setup. Keep the default packet topic `its/+/packet` if you use the V2X2MAP topic layout.

### Install ITS-G5 Explorer

- **HACS.** Open the repository with the button below and download the integration. You can also add `https://github.com/kyberpunk/ha-its-g5` manually as a custom **Integration** repository.
- **Manual.** Copy the entire [`custom_components/its_g5`](custom_components/its_g5/) directory, including `www/panel.js`, into `config/custom_components/`.

[![Open ITS-G5 Explorer in HACS](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=kyberpunk&repository=ha-its-g5&category=integration)

Restart Home Assistant. Open the setup button below or choose **Settings → Devices & services → Add integration → ITS-G5 Explorer**.

[![Open ITS-G5 Explorer setup in Home Assistant](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=its_g5)

### MQTT topic and payload

For node ID `mobile01`, V2X2MAP publishes to `its/mobile01/packet`. Explorer’s default subscription `its/+/packet` uses the single `+` level as the receiver ID.

Each publication carries the raw bytes of one captured IEEE 802.11 frame, starting at its MAC header. V2X2MAP strips the `ITS5` USB transport header before publishing the frame with MQTT QoS 0 and retain disabled. The USB timestamp and phone GPS are absent from this payload, so Explorer records the Home Assistant reception time. JSON, Base64 and capture-file wrappers require conversion to raw frames before publishing. [V2X2MAP USB frame reader](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/FrameReader.kt) · [MQTT publish implementation](https://github.com/pit711/v2x2map/blob/c143be555c6bf6b2e744734c9a680dea19fbb271/android/app/src/main/java/org/opentrafficmap/receiver/MqttBridge.kt)

The optional status topic `its/+/status` accepts `online` and `offline`, including retained status. It shows the last status reported by the sender. Explorer skips retained packet replays on the packet topic.

Explorer can recover a decodable frame followed by the eight- or twelve-byte trailers observed in V2X2MAP captures. It labels the packet **Partial** with an **Unrecognized capture trailer** diagnostic. **Original bytes** retains the full MQTT payload. PCAP exports contain the protocol-bounded frame. On upgrade, earlier trailer failures are retried and older SPATEM summaries are filled in as the decoder catches up.

## Alternative receiver compatibility

Other receivers can feed Explorer if they publish one raw ITS-G5 frame per MQTT message on a matching topic. Configure the topic pattern to match the sender and verify a sample in the packet inspector before relying on its decoded fields.

| Source | Verification status |
| --- | --- |
| Synthetic binary MQTT publisher | Verified in Docker through Home Assistant MQTT, including decoding, archiving, visualization and byte-for-byte export. [Test report](TESTING.md#coverage) |
| V2X2MAP Android | A real frame captured over Bluetooth and archived by Home Assistant was decoded as CAM in an offline check. The reviewed USB path uses the same MQTT payload format. Live USB and VPN recovery testing remains pending. [V2X2MAP source](https://github.com/pit711/v2x2map/tree/c143be555c6bf6b2e744734c9a680dea19fbb271/android) |
| Direct MQTT or another receiver | Expected when the publisher emits the same raw frame format to a broker Home Assistant can subscribe to. The OpenTrafficMap firmware has a raw `packet` publisher, so a wired receiver is a candidate. The OpenTrafficMap broker’s documented `packet/json` feed uses a different format. [OpenTrafficMap firmware publisher](https://codeberg.org/opentrafficmap/its-g5-receiver-firmware/src/branch/main/main/mqtt.cpp) · [OpenTrafficMap MQTT topics](https://wiki.opentrafficmap.org/en%3Asoftware%3Amqtt#topics) |

## Screenshots

**Native Home Assistant Map in dark mode**

![Dark Home Assistant Map card showing synthetic Prague traffic with radio tower, junction and roadworks icons](docs/screenshots/native-map.png)

**Explorer on a phone**

<img src="docs/screenshots/mobile-map.png" alt="Explorer map in the Home Assistant dark theme with local markers and a compact packet drawer" width="360" />
<img src="docs/screenshots/mobile-packet.png" alt="Mobile packet inspector showing an unverified signed CAM message, its coordinates, download options and protocol fields" width="360" />

The native map and mobile examples use synthetic traffic in Prague. [Map data © OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

## Use

The sidebar opens on **Map**. Set the period in the top toolbar and open **Filters** to narrow results by receiver, station, message type and other packet fields. **Latest positions** shows the newest attributable position for each object within the selected period. **Cluster observations** groups actual matching receptions by proximity, including repeats. Zoom in or filter if the map reaches its 500-position response limit. Use **Fit points** to frame the matching locations across the full selected area and time.

- CAM markers use the reported station type, including bus, tram, passenger car, truck and special vehicle. A small arrow shows the reported heading. Reports with an unknown type use a generic dot or arrow. Live mobile reports fade after 30 seconds and leave the latest map after five minutes by default. Historical periods and observation queries keep their selected time ranges.
- A radio mast marks a roadside unit and a warning triangle marks a DENM event. A junction marks MAPEM layout data and a traffic light marks SPATEM signal timing. A dashed marker outline indicates a position derived from earlier MAPEM.
- At a shared position, a junction and traffic light appear together. Overlapping CAM vehicles and nearby DENM warnings also appear side by side. Select the pair to open either report. A count badge shows additional co-located reports. Select a numbered cluster covering different positions to zoom in. **Related messages** opens matching station, intersection or DENM action history.

For example, filter for **SPATEM**, choose **Fit points**, then select a traffic light. **Source MAPEM** opens the packet used to place the marker. Use **Messages** to browse the same period without the map, **Stations** for station identifiers, and **Settings** for receiver names, storage and notification rules.

CAM (Cooperative Awareness Message) reports show the station type, reported speed and compass heading when available. DENM (Decentralized Environmental Notification Message) reports show the reported road event, such as **Major roadworks**, or a cancellation or negation. These summaries appear in **Messages**, the packet drawer and selected map reports. Grouped rows show the latest report. **Inspect packet** has additional fields such as CAM drive direction and the DENM event ID, timestamps and validity window. Reports describe what a sender transmitted at the time and may be incomplete or out of date.

Choose **IVIM** in **Filters** to find reported road signs, speed limits and lane restrictions. Select a road-sign marker or open **Inspect packet** for the reported conditions, original text and validity period when available. The marker shows the sender’s reference point, which may be away from the affected road. Reports without coordinates remain available in **Messages**.

To see short CAM trajectories, open **Map → Filters**, check **CAM trails**, then choose **Apply filters**. This optional layer starts off on each new panel session and works in both map modes. It links up to 30 seconds of reported positions before the newest visible CAM from each receiver and station ID. Explorer draws up to 20 trails using at most 300 samples per sender. Gaps over five seconds, missing positions, type changes and implausible jumps break a trail. Station IDs can change or be reused, so treat these lines as short sequences of observations.

For a longer route, select a mobile CAM marker or packet row and choose **Show full CAM trail**. Explorer loads that station’s recorded positions from the same receiver across the selected period, including positions outside the current map view. The **Live** period covers the last hour. Choose a longer or custom period for older positions. **Fit trail** frames the route and **Clear trail** returns to the previous map layers. Missing reports and implausible jumps leave breaks in the trail.

![CAM trails on the Explorer map in Brno with a selected bus reporting 37 km/h and an easterly heading](docs/screenshots/cam-trails.png)

### Explore intersections and signal phases

MAPEM describes an intersection’s lanes and their connections. **Messages**, the packet drawer and map reports show layout counts. **Inspect packet → Intersection layout** lists each lane, its reported destinations and any signal groups. When a report contains several intersections, use the entry selector. Select a single MAPEM map marker or use **Show layout** in the shared report sheet. The main map draws that layout at zoom 17 and above. Use **Zoom to lanes** to center it.

Open **Explore intersection** from either report. Select a lane, movement or signal group to find its links. **Lane layout** uses the geographic centerlines transmitted in MAPEM. Curved links illustrate the reported connections. **Connection diagram** shows the same relationships schematically and works when lane coordinates are missing or unsupported. CAM trails stay on the main map.

An archived report opens at its MQTT reception time. Scrub or play the signal window, select a playback speed, or move to the earlier or later minute. **Go live** follows incoming reports. **Original report** returns to the archived starting point. Explorer colors movements only when it can match the signal report to an earlier layout for the same receiver, intersection and revision. Phases expire after two seconds, or sooner if the reported state or layout changes. When the source is missing or ambiguous, the signal reports remain available and the movements stay neutral.

SPATEM rows show compact phase counts. Expand the summary to read each group’s phase and any reported timing estimate. Open a recorded packet, or choose **Predictions at report** in the **Signal timeline**, to see what the sender predicted for each group. The striped band shows the earliest-to-latest window. The tick marks the most likely or scheduled change. Select a group for the next predicted phase and, when explicitly supported by the report, time to green. All estimates are relative to when the sender generated that packet. If the sender’s clock or timing is missing, Explorer still shows the reported phase.

Use **Previous report** and **Next report** in Intersection Explorer to step through the selected recording. While scrubbing, a forecast remains visible for up to two seconds after reception. **Original report** returns to the exact packet you opened. Exploring the same packet again gives the same estimate, even if your cursor moves within that report’s two-second window.

![SPATEM signal timeline showing one minute of reported phases for 15 signal groups at intersection 442](docs/screenshots/spatem-timeline.png)

### Browse packets and configure the map

Expand the packet drawer to browse results while keeping the map available. It includes packets without usable positions, including unsupported messages and SPATEM packets for which the archive has no unambiguous earlier geometry. Select any packet to see its available protocol tree and download its original bytes or decoded JSON. PCAP is available for validated frames of a single link type and timestamps represent Home Assistant reception. Signed packets are labeled **Signed · unverified**.

To find GeoNetworking beacons, choose **Message type → GeoNetworking Beacon**. Open a packet to inspect its GeoNetworking headers and source position vector.

If packets appear in the drawer but the map area is empty, use **Fit points** to find positions outside the viewport. If the packets have no usable coordinates, you can still inspect them in the drawer.

Drag to pan and use the mouse wheel, pinch, double-click or zoom buttons to zoom. With the map focused, use the arrow keys to pan and the plus and minus keys to zoom. **Expand map** opens a larger view, including on phones. Escape or Back closes the foremost overlay. Use **Legend** to look up marker symbols.

Explorer uses a previously saved manual view for this Home Assistant instance and user. On a first visit it can center near your device if the browser has already granted location access. Otherwise, it starts at your configured Home Assistant location, with Prague as the fallback. Use **My location** to request browser access or recenter and **Reset map view** to clear the saved view. Device coordinates are used to center the map and are excluded from the packet archive. [Home Assistant location settings](https://www.home-assistant.io/docs/configuration/basic/)

Explorer fetches default OpenStreetMap raster tiles through Home Assistant’s authenticated proxy. In **Settings → Map tiles**, choose **Coordinate grid** to turn off tile requests or **Custom tiles** to use an HTTPS XYZ URL containing `{z}`, `{x}` and `{y}` with the provider’s attribution. Your browser contacts the custom tile provider directly. If tiles fail, you can retry while continuing to use the markers, coordinates and packet list. Home Assistant styles its own Map separately. [Home Assistant Map tiles](https://www.home-assistant.io/integrations/map_tiles/)

Manual Send invokes an existing authorized Home Assistant notification target. Automatic rules are off initially and use both rule and destination cooldowns. Automatic alerts apply to recent live packets after their first decode attempt. Lab traffic under `lab/` is excluded. Sending reports whether Home Assistant completed the call. The packet preview excludes payload and position. Only explicitly configured existing Companion actions are offered alongside available notify entities and the local persistent notification destination.

## Choose who can use Explorer

Go to **Settings → Devices & services → ITS-G5 Explorer → Configure → Explorer access**. **Administrators only** is the default. Choose **All signed-in users (read-only)** to let regular Home Assistant users open Explorer, browse the live map and packet history, and download original bytes, JSON or PCAP. Configuration, archive deletion and sending notifications require an administrator.

The access setting applies to Explorer. Use the separate location-sharing setting to publish selected locations on the Home Assistant Map.

## Show locations on Home Assistant Map

1. As an administrator, open **ITS-G5 Explorer → Settings → Home Assistant Map**.
2. Select **Share locations with Home Assistant**, choose the types to share, and save. Sharing defaults to off for new and existing setups. Roadside units, intersections and currently reported hazards are preselected. Mobile stations are off initially and require a separate confirmation.
3. Open the Home Assistant **Map** dashboard. With **Show all** enabled, eligible entities appear when the dashboard loads. On Home Assistant 2026.12.4, the stock dashboard and plain source card may show names or clusters. A Map card with icon labels shows the radio tower, branching junction, hazard and vehicle glyphs when the markers are visible individually. [Home Assistant Map card](https://www.home-assistant.io/dashboards/map/)

```yaml
type: map
geo_location_sources:
  - source: its_g5
    label_mode: icon
```

By default, the integration shares up to 100 current markers. Infrastructure expires 30 days after its last eligible reception or when the supporting archive records are gone. Mobile markers expire after five minutes by default. An active reported hazard expires according to the DENM validity period and is removed when a newer cancellation or negation supersedes it. Shared positions are unverified and intended for visual context.

Native markers open Home Assistant entity details. Use Explorer for the original packet, history or export. Users who can access the shared entities can see their locations. Recorder and backups may retain earlier positions. To remove the active markers, turn off **Share locations with Home Assistant** and save.

## Storage and backup

The archive lives at `config/its_g5/archive.sqlite3`, outside the integration directory and Home Assistant Recorder. The setup form defaults to 30 days and offers indefinite retention. It also defaults to a 256 MiB reserve. A warning appears before the reserve is reached. The integration stops accepting packets when free disk space drops below the reserve and resumes when the archive is writable again. Existing history remains readable if the underlying volume allows it. Queue overload, paused recording, oversized payloads and write failures have separate counters. The receiver packet count is the lifetime committed total for that archive, including expired and deleted packets. Runtime diagnostics counters reset at reload or restart.

After an upgrade, Explorer fills in MAPEM lane summaries and older CAM motion fields in background batches. It also rechecks retained packets previously marked as using an unsupported BTP port, so older IVIM captures become filterable and appear in Explorer. The refresh preserves original reception timestamps, packet IDs and bytes.

Keep the persistent config volume when replacing or upgrading the container. Stop Home Assistant cleanly before copying the archive directory as a backup. Preserve any SQLite sidecar files present in that stopped directory. Restore into the same config path with Home Assistant stopped, preserve file access for its container user, then restart. For deliberate removal, remove the config entry, stop Home Assistant, back up as needed, and delete `config/its_g5/` explicitly.

## Development

Build the panel with Node.js 22 using `npm --prefix frontend ci` and `npm --prefix frontend run build`. The built assets live inside the integration. The lab uses a dedicated Docker Compose project, named volume, loopback-only ports and an isolated MQTT broker. It does not need the owner's device or broker. Reproduction commands and coverage are in [TESTING.md](TESTING.md).

## License

ITS-G5 Explorer’s original code uses the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency licenses.
