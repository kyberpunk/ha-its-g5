# ITS-G5 Explorer

## Introduction and acknowledgements

Inspect live and archived ITS-G5 traffic from vehicles and roadside infrastructure in Home Assistant. The project is for traffic engineers and anyone learning cooperative intelligent transport systems (C-ITS). Use it to see what a receiver picked up near an intersection, inspect a signal-priority request or response, and trace decoded fields back to the original packet bytes.

ITS-G5 Explorer is a standalone Home Assistant integration designed for the V2X2MAP receiver ecosystem. Thanks to OpenTrafficMap for the original ESP32-C5 receiver firmware, and to V2X2MAP for adapting that firmware for mobile use and providing the Android app that forwards packets over MQTT. [OpenTrafficMap receiver firmware](https://codeberg.org/opentrafficmap/its-g5-receiver-firmware) · [V2X2MAP](https://github.com/pit711/v2x2map)

**Alpha release.** The code was written by GPT.

## How it works

1. Vehicles and roadside units broadcast ITS-G5 messages over 5.9 GHz IEEE 802.11p. An ESP32-C5 running compatible receiver firmware captures nearby frames.
2. The ESP32-C5 sends the captured frames over USB to an Android phone in USB-OTG host mode. V2X2MAP forwards the frame bytes for the message types you enable.
3. An MQTT broker delivers those packets to Home Assistant. The phone can reach a broker on its local network or use a VPN to reach a private broker remotely.
4. ITS-G5 Explorer subscribes through Home Assistant’s MQTT integration. It preserves the original bytes in SQLite, decodes supported messages locally, and displays the results in the map and packet inspector.

## Architecture diagram

![ITS-G5 broadcasts go to an ESP32-C5, then over USB-OTG to V2X2MAP on Android. The phone publishes packets to an MQTT broker, optionally over a VPN. Home Assistant decodes them for the SQLite archive and interactive map.](docs/images/architecture.svg)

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

## Alternative receiver compatibility

Other receivers can feed Explorer if they publish one raw ITS-G5 frame per MQTT message on a matching topic. Configure the topic pattern to match the sender and verify a sample in the packet inspector before relying on its decoded fields.

| Source | Verification status |
| --- | --- |
| Synthetic binary MQTT publisher | Verified in Docker through Home Assistant MQTT, including decoding, archiving, visualization and byte-for-byte export. [Test report](TESTING.md#coverage) |
| V2X2MAP Android over USB | The reviewed source matches the MQTT contract. Physical receiver, phone and VPN testing remains pending. [V2X2MAP source](https://github.com/pit711/v2x2map/tree/c143be555c6bf6b2e744734c9a680dea19fbb271/android) |
| Direct MQTT or another receiver | Expected when the publisher emits the same raw frame format to a broker Home Assistant can subscribe to. The OpenTrafficMap firmware has a raw `packet` publisher, so a wired receiver is a candidate. The OpenTrafficMap broker’s documented `packet/json` feed uses a different format. [OpenTrafficMap firmware publisher](https://codeberg.org/opentrafficmap/its-g5-receiver-firmware/src/branch/main/main/mqtt.cpp) · [OpenTrafficMap MQTT topics](https://wiki.opentrafficmap.org/en%3Asoftware%3Amqtt#topics) |

## Screenshots

**Desktop map and live packet list**

![ITS-G5 Explorer showing packet markers over Prague streets and bridges, with grouped messages below](docs/screenshots/desktop-map.png)

Synthetic packets shown on a map of Prague. [Map data © OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

**Mobile packet inspector**

<img src="docs/screenshots/mobile-packet.png" alt="Mobile packet inspector showing an unverified signed CAM message, its coordinates, download options and protocol fields" width="360" />

## Use

The sidebar opens on the **Map**. In **Messages**, filter history by receiver, station or message type and expand grouped results. Use **Stations** for observed identifiers and **Settings** for receiver names, storage and notification rules. Archive access and settings require a Home Assistant administrator.

Select any packet to see its available protocol tree and download its original bytes or decoded JSON. PCAP is available for validated frames of a single link type and timestamps represent Home Assistant reception. The message list also includes packets without attributable coordinates. Signed packets are labeled **Signed · unverified**.

Explorer shows OpenStreetMap streets by default using the same tile service as Home Assistant’s Map dashboard. Home Assistant fetches the raster tiles through its built-in proxy, so there’s no provider account or API key to configure. [Home Assistant Map tiles](https://www.home-assistant.io/integrations/map_tiles/)

The map opens near your device if the browser has already granted location access. Otherwise, it starts at your configured Home Assistant location or at Prague if those coordinates are unavailable. Use **My location** to request browser access or recenter, and **Fit points** to show the packet positions matching your filters. Explorer uses browser location to center the view and does not record it in the packet archive. [Home Assistant location settings](https://www.home-assistant.io/docs/configuration/basic/)

In **Settings → Map tiles**, choose **Coordinate grid** to turn off tile requests or **Custom tiles** to use an HTTPS XYZ URL containing `{z}`, `{x}` and `{y}` with the provider’s required attribution. Your browser contacts a custom tile provider directly.

Manual Send invokes an existing authorized Home Assistant notification target. Automatic rules are off initially and use both rule and destination cooldowns. Automatic alerts apply to recent live packets after their first decode attempt. Lab traffic under `lab/` is excluded. Sending reports whether Home Assistant completed the call. The packet preview excludes payload and position. Only explicitly configured existing Companion actions are offered alongside available notify entities and the local persistent notification destination.

## Storage and backup

The archive lives at `config/its_g5/archive.sqlite3`, outside the integration directory and Home Assistant Recorder. The setup form defaults to 30 days and offers indefinite retention. It also defaults to a 256 MiB reserve. A warning appears before the reserve is reached. The integration stops accepting packets when free disk space drops below the reserve and resumes when the archive is writable again. Existing history remains readable if the underlying volume allows it. Queue overload, paused recording, oversized payloads and write failures have separate counters. The receiver packet count is the lifetime committed total for that archive, including expired and deleted packets. Runtime diagnostics counters reset at reload or restart.

Keep the persistent config volume when replacing or upgrading the container. Stop Home Assistant cleanly before copying the archive directory as a backup. Preserve any SQLite sidecar files present in that stopped directory. Restore into the same config path with Home Assistant stopped, preserve file access for its container user, then restart. For deliberate removal, remove the config entry, stop Home Assistant, back up as needed, and delete `config/its_g5/` explicitly.

## Development

Build the panel with Node.js 22 using `npm --prefix frontend ci` and `npm --prefix frontend run build`. The built assets live inside the integration. The lab uses a dedicated Docker Compose project, named volume, loopback-only ports and an isolated MQTT broker. It does not need the owner's device or broker. Reproduction commands and coverage are in [TESTING.md](TESTING.md).

## License

ITS-G5 Explorer’s original code uses the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency licenses.
