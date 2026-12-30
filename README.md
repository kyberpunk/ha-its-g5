# ITS-G5 Explorer

Inspect live and archived ITS-G5 traffic from vehicles and roadside infrastructure in Home Assistant. The project is for traffic engineers and anyone learning cooperative intelligent transport systems (C-ITS). Use it to see what a receiver picked up near an intersection, inspect a signal-priority request or response, and trace decoded fields back to the original packet bytes.

ITS-G5 Explorer receives binary packets through Home Assistant MQTT and preserves the original payloads in a local SQLite archive. You can filter history by receiver, station or message type, plot packets with known locations, and export the original bytes, decoded JSON or compatible PCAP files. Archive access and settings require a Home Assistant administrator.

**Alpha release.** The code was written by GPT.

## Screenshots

**Desktop map and live packet list**

![ITS-G5 Explorer showing packet markers over Prague streets and bridges, with grouped messages below](docs/screenshots/desktop-map.png)

Synthetic packets shown on a map of Prague. [Map data © OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

**Mobile packet inspector**

<img src="docs/screenshots/mobile-packet.png" alt="Mobile packet inspector showing an unverified signed CAM message, its coordinates, download options and protocol fields" width="360" />

## Install

The current target is Home Assistant Container 2026.12 with a persistent config volume and a connected MQTT integration. See the [verification report](TESTING.md) for the versions and setups tested.

1. Copy the entire [`custom_components/its_g5`](custom_components/its_g5/) directory, including `www/panel.js`, into `config/custom_components/`.
2. Restart Home Assistant.
3. Use the button below to open ITS-G5 Explorer setup, or choose **Settings → Devices & services → Add integration → ITS-G5 Explorer**.

[![Open ITS-G5 Explorer setup in Home Assistant](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=its_g5)

If you use HACS, open the repository with the button below and download the integration. Then continue with steps 2 and 3. You can also add `https://github.com/kyberpunk/ha-its-g5` manually as a custom **Integration** repository.

[![Open ITS-G5 Explorer in HACS](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=kyberpunk&repository=ha-its-g5&category=integration)

## Configure MQTT

The default binary topic is `its/+/packet` and the optional status topic is `its/+/status`. Use a single `+` level for the receiver ID. MQTT packets carry one original binary frame per message. Status payloads are `online` or `offline`, with retained status accepted. Binary retained replays are counted and skipped. A silent receiver does not change its last reported status. The Android USB bridge sends frame payloads, so the archive time is Home Assistant reception and receiver coordinates are absent.

Configure the app to use the intended private broker over its VPN and disable public forwarding. Existing Home Assistant MQTT authentication applies. See the plan for the owner’s hardware and recovery acceptance steps.

## Use

The sidebar opens on the **Map**. Use **Messages** for filtering and grouped history, **Stations** for observed identifiers, and **Settings** for receiver names, storage and notification rules. Select any packet to see its complete available protocol tree and download its original bytes or decoded JSON. PCAP is available for validated frames of a single link type and timestamps represent Home Assistant reception. A message without attributable coordinates can still be inspected from the message list. Signed packets are labeled **Signed · unverified**.

The map starts with a local grid. To enable base tiles, set an HTTPS XYZ URL containing `{z}`, `{x}` and `{y}` and provide the tile attribution required by the provider. The browser sends the requested tile coordinates and its normal request metadata directly to that provider.

Manual Send invokes an existing authorized Home Assistant notification target. Automatic rules are off initially and use both rule and destination cooldowns. Automatic alerts apply to recent live packets after their first decode attempt. Lab traffic under `lab/` is excluded. Sending reports whether Home Assistant completed the call. The packet preview excludes payload and position. Only explicitly configured existing Companion actions are offered alongside available notify entities and the local persistent notification destination.

## Storage and backup

The archive lives at `config/its_g5/archive.sqlite3`, outside the integration directory and Home Assistant Recorder. The setup form defaults to 30 days and offers indefinite retention. It also defaults to a 256 MiB reserve. A warning appears before the reserve is reached. The integration stops accepting packets when free disk space drops below the reserve and resumes when the archive is writable again. Existing history remains readable if the underlying volume allows it. Queue overload, paused recording, oversized payloads and write failures have separate counters. The receiver packet count is the lifetime committed total for that archive, including expired and deleted packets. Runtime diagnostics counters reset at reload or restart.

Keep the persistent config volume when replacing or upgrading the container. Stop Home Assistant cleanly before copying the archive directory as a backup. Preserve any SQLite sidecar files present in that stopped directory. Restore into the same config path with Home Assistant stopped, preserve file access for its container user, then restart. For deliberate removal, remove the config entry, stop Home Assistant, back up as needed, and delete `config/its_g5/` explicitly.

## Development

Build the panel with Node.js 22 using `npm --prefix frontend ci` and `npm --prefix frontend run build`. The built assets live inside the integration. The lab uses a dedicated Docker Compose project, named volume, loopback-only ports and an isolated MQTT broker. It does not need the owner's device or broker. Reproduction commands and coverage are in [TESTING.md](TESTING.md).

The [implementation plan](ITS-G5-Explorer-Codex-Plan.md) contains the original requirements and reference sources.

## License

ITS-G5 Explorer’s original code uses the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency licenses.
