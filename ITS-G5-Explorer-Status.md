# ITS-G5 Explorer implementation status

## Current checkpoint

The HA integration, binary decoder and fixture publisher, SQLite archive, frontend source and bundled panel are implemented. The GitHub repository is [kyberpunk/ha-its-g5](https://github.com/kyberpunk/ha-its-g5). The integration uses admin-only archive APIs, immutable packet IDs, a preview cutoff for deletions, and decoder metadata recorded separately from the on-demand inspection tree.

The [testing report](TESTING.md) contains reproduction commands, screenshots and measurements. Thirty Python tests passed on Python 3.12, both Chromium panel tests passed, and the assembled panel passed desktop and portrait checks inside Home Assistant. The Docker smoke test on Home Assistant 2026.12.4 and Mosquitto 2.0.23 covered all 11 synthetic receptions, byte-faithful downloads, real HA subscriptions, retention and deletion behavior, notification checks, permissions, persistence through normal and forced restarts, disk pause and recovery, and broker reconnection. TShark 4.6.9 independently identified all nine frames in the compatible PCAP export. The matching ARM64 HA image emulated the decoder test successfully. A 30-second x86-64 Docker run committed all 1,500 frames at 50 packets/s with zero drops.

The manual install archive is `dist/its-g5-explorer-0.1.0.zip`. Only the integration directory is included, and a fresh Docker Home Assistant instance passed config flow using the extracted ZIP. The dedicated local Docker lab remains available at loopback port 18123.

## Release and hardware checks

Confirm the owner's physical Raspberry Pi container, private broker and Samsung S24 USB/VPN recovery. Capture a representative licensed receiver sample before claiming live framing compatibility. OpenTrafficMap, real Companion notification delivery and installation through HACS remain pending. The project's own code uses the [MIT License](LICENSE), with separately installed dependencies listed in [third-party notices](THIRD_PARTY_NOTICES.md).
