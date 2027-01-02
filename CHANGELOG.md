# Changelog

## Unreleased

- Show CAM station-type icons and heading pointers on the Explorer map.

- Explore recorded SPATEM predictions by signal group, including reported change windows, likely times, and explicitly timed future green phases. Step between archived reports in Intersection Explorer and return to the exact original packet.
- Index predictions for retained SPATEM packets in background batches while preserving the original captures and reception times.

- Decode IVIM reports and show sender-reported signs, restrictions and text in Explorer. Filter IVIM in the map, archive and notification rules, and reprocess retained unsupported-port captures after upgrading.
- Keep IVIM cancellations and negations ahead of repeats with the same reported timestamp. Flag scheduled speed limits and show explicit speed attributes from custom sign catalogues in packet details.

- Show a mobile CAM sender’s full recorded trail for the selected period, with controls to fit or clear it.

- Identify GeoNetworking beacons in the packet list and filters. Refresh previously unsupported beacon captures while preserving the original bytes.

- Show MAPEM lane and connection summaries, geographic centerlines, and a schematic connection view in Intersection Explorer.
- Replay archived or live SPATEM phases by signal group, using the matching earlier MAPEM layout when the archive can verify it.
- Show a paired junction and traffic light at co-located MAPEM and SPATEM reports. Improve native Home Assistant Map icon labels for roadside units, intersections, hazards and mobile stations.
- Index MAPEM summaries in existing archives in the background while preserving packet IDs, reception times and original bytes.

- Show readable DENM event and CAM motion summaries in message rows, map reports and the packet inspector.
- Add optional CAM trails for Latest positions and Cluster observations, covering up to 30 seconds of sampled positions per visible sender.
- Refresh older CAM metadata in the background while preserving archived captures and packet IDs.

- Open signal timelines from SPATEM map reports, show reported phases in the packet inspector, and refresh the panel module URL when the bundle changes.
- Add a grouped SPATEM timeline with recorded phases by intersection and signal group.
- Decode bounded ITS-G5 frames with the eight- and twelve-byte trailers observed in V2X2MAP captures. Explorer flags the unidentified bytes and retries archived packets that previously failed the trailer check.
- Show reported SPATEM phase counts and expandable per-group details in the packet list, map drawer and selected map marker. Older SPATEM packets get summaries as the archive decoder catches up.
- Added an Explorer access option that gives signed-in Home Assistant users read-only access to the map, archive and packet downloads. The default is administrators only.
- Replaced the Explorer map with a bundled Leaflet map, responsive filters and packet drawer, and persistent manual views. Fit points uses the full matching extent. Latest DENM positions follow action updates, and observation clusters count packet receptions.
- Added optional sharing of current roadside units, intersections, reported hazards and mobile positions as Home Assistant geolocation entities. Sharing defaults to off. The archive migration adds bounded DENM replay suppression metadata and preserves original frames.
- Updated the architecture diagram, map screenshots and isolated lab checks.

## 0.1.0

- Initial ITS-G5 Explorer custom integration and sidebar.
- Binary MQTT ingestion, SQLite history, packet inspection, exports, receiver sensors and optional packet notifications.
- Isolated Docker lab and synthetic fixture tooling for development.
