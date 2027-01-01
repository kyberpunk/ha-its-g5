"""Exercise archive transactions, history queries, and map provenance."""

import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from custom_components.its_g5.archive import Archive, _MIGRATIONS
from custom_components.its_g5.decoder import decode
from custom_components.its_g5.exports import encode_pcap
from tools.fixtures import fixtures


class TestArchive(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "archive.sqlite3"
        self.open_archive()

    def open_archive(self):
        self.archive = Archive(self.path)
        self.addCleanup(self.archive.close)

    def record(self, received_us, receiver="north", payload=b"\x00\xff\x00frame"):
        return {"received_us": received_us, "receiver": receiver, "topic": f"lab/its/{receiver}/packet", "payload": payload}

    def sample(self, time, *, receiver="north", station=123, station_type=None, message="CAM", locations=(), references=()):
        packet_id, = self.archive.insert_many((self.record(time, receiver),))
        self.archive.save_decode(packet_id, {
            "state": "complete", "version": "test", "message_type": message, "station_id": station,
            "station_type": station_type,
            "security": "unsigned", "summary": f"{message} sample", "locations": locations, "references": references,
        })
        return packet_id

    def test_duplicates_malformed_and_pending_survive_reopen(self):
        records = [self.record(2), self.record(2), self.record(1, "south", b"\x00\xfe"), self.record(3, "south", b"")]
        ids = self.archive.insert_many(records)
        self.archive.save_decode(ids[2], {"state": "malformed", "error": "truncated"})
        self.archive.close()
        self.open_archive()

        self.assertEqual(len(set(ids)), len(records))
        self.assertEqual([self.archive.detail(packet_id)["payload"] for packet_id in ids], [r["payload"] for r in records])
        self.assertEqual([row["id"] for row in self.archive.pending()], [ids[0], ids[1], ids[3]])
        self.assertEqual(self.archive.detail(ids[2])["error"], "truncated")
        self.assertEqual(self.archive.stats()["decode_states"], {"pending": 3, "malformed": 1})

    def test_transaction_rolls_back_receiver_counts_and_all_decode_changes(self):
        with self.assertRaises(KeyError):
            self.archive.insert_many([self.record(1), {"received_us": 2}])
        self.assertEqual(self.archive.stats()["packet_count"], 0)
        self.assertEqual(self.archive.receivers(), [])

        packet_id = self.sample(3, locations=[{"role": "station", "latitude": 0, "longitude": 0}])
        with self.assertRaises(KeyError):
            self.archive.save_decode(packet_id, {"state": "partial", "references": [{}]})
        detail = self.archive.detail(packet_id)
        self.assertEqual(detail["state"], "complete")
        self.assertEqual(detail["locations"][0]["longitude"], 0)
        self.assertEqual(self.archive.stats()["decode_states"], {"complete": 1})

    def test_receiver_status_has_independent_timestamp_and_lifetime_count(self):
        self.archive.record_status("north", False, 10)
        self.archive.record_status("north", True, 9)
        self.assertFalse(self.archive.receivers()[0]["online"])
        self.assertIsNone(self.archive.receivers()[0]["last_received_us"])
        self.archive.insert_many([self.record(3), self.record(2), self.record(4, "south")])
        self.archive.expire(4)
        self.archive.record_status("north", True, 11)
        north, south = self.archive.receivers()
        self.assertEqual(north, {
            "receiver": "north", "first_received_us": 2, "last_received_us": 3,
            "packet_count": 2, "online": True, "status_received_us": 11,
        })
        self.assertIsNone(south["online"])
        self.assertEqual(self.archive.stats()["packet_count"], 1)

    def test_pagination_groups_and_station_profiles(self):
        first = self.sample(10, locations=[{"role": "station", "latitude": 50, "longitude": 14}])
        second, third = self.sample(20), self.sample(20)
        first_denm = self.sample(19, message="DENM")
        first_south = self.sample(16, receiver="south")
        unknown = [self.sample(17, station=None), self.sample(18, station=None)]

        first_page = self.archive.query({"end_us": 21}, 2)
        self.assertEqual([row["id"] for row in first_page["items"]], [third, second])
        self.assertNotIn("payload", first_page["items"][0])
        self.sample(22)
        second_page = self.archive.query({"end_us": 21}, 3, first_page["cursor"])
        self.assertEqual([row["id"] for row in second_page["items"]], [first_denm, *reversed(unknown)])
        groups = self.archive.groups({"end_us": 21}, 1)
        cam = groups["items"][0]
        self.assertEqual((cam["id"], cam["count"], cam["first_received_us"], cam["last_received_us"]), (third, 3, 10, 20))
        remainder = self.archive.groups({"end_us": 21}, 10, groups["cursor"])
        self.assertEqual([row["id"] for row in remainder["items"]], [first_denm, *reversed(unknown), first_south])
        profile, south_profile = self.archive.stations({"end_us": 21})["items"]
        self.assertEqual(profile["count"], 4)
        self.assertEqual(profile["message_types"], ["CAM", "DENM"])
        self.assertEqual(profile["position"], {"latitude": 50.0, "longitude": 14.0, "received_us": 10, "packet_id": first})
        self.assertEqual(south_profile["receiver"], "south")
        self.assertIsNone(south_profile["position"])
        self.assertEqual(self.archive.query({"search": "%"})["items"], [])
        self.assertEqual(len(self.archive.query({"search": "DENM"})["items"]), 1)

    def test_historical_map_matching_and_ambiguity(self):
        ref = {"kind": "intersection", "region": 3, "intersection_id": 21, "revision": 4}

        def intersection(latitude, **overrides):
            return {"role": "intersection", "region": 3, "intersection_id": 21, "revision": 4,
                    "latitude": latitude, "longitude": 14, **overrides}

        first = self.sample(10, station=100, message="MAPEM", locations=[intersection(50), intersection(51, intersection_id=22)])
        self.sample(12, station=100, message="MAPEM", locations=[intersection(55, revision=5)])
        self.sample(13, station=101, message="MAPEM", locations=[intersection(56, region=5)])
        self.sample(14, receiver="south", station=100, message="MAPEM", locations=[intersection(56)])
        earlier = self.sample(9, message="SPATEM", references=[ref])
        matched = self.sample(15, message="SPATEM", references=[ref])
        self.sample(16, station=100, message="MAPEM", locations=[intersection(53)])
        self.sample(17, station=200, message="MAPEM", locations=[intersection(54)])
        ambiguous = self.sample(18, message="SPATEM", references=[ref])

        points = self.archive.map_points({"message_type": "SPATEM"}, mode="observations")["items"]
        self.assertEqual([point["packet_id"] for point in points], [matched])
        self.assertEqual((points[0]["latitude"], points[0]["source_packet_id"], points[0]["derived"]), (50.0, first, True))
        found = self.archive.query({"intersection_id": 21, "region": 3, "message_type": "SPATEM"})["items"]
        self.assertEqual([row["id"] for row in found], [ambiguous, matched, earlier])
        direct = self.archive.map_points({"message_type": "MAPEM", "end_us": 11})["items"]
        self.assertEqual({point["intersection_id"] for point in direct}, {21, 22})

    def test_map_uses_latest_position_before_applying_bounds(self):
        early = self.sample(10, locations=[{"role": "station", "latitude": 50, "longitude": 175}])
        late = self.sample(12, locations=[{"role": "station", "latitude": 50, "longitude": 14}])
        event = self.sample(14, message="DENM", locations=[{"role": "event", "latitude": 49, "longitude": -175}])
        bounds = [170, 45, -170, 55]
        latest = self.archive.map_points({}, bounds=bounds)["items"]
        self.assertEqual([point["packet_id"] for point in latest], [event])
        observations = self.archive.map_points({}, mode="observations", bounds=bounds)["items"]
        self.assertEqual([point["packet_id"] for point in observations], [event, early])
        self.assertTrue(self.archive.map_points({}, limit=1, mode="observations")["truncated"])
        self.assertEqual([point["packet_id"] for point in self.archive.map_points({})["items"]], [event, late])

    def test_signal_reports_are_scoped_to_the_packet_and_map_intersection(self):
        stops = [{"group": 1, "phase": "stop-And-Remain"}]
        greens = [{"group": 1, "phase": "protected-Movement-Allowed"}]
        reports = [{"region": 3, "intersection_id": key, "groups": groups}
                   for key, groups in ((21, stops), (22, greens), (23, stops))]
        self.sample(10, station=100, message="MAPEM", locations=[
            {"role": "intersection", "region": 3, "intersection_id": key, "revision": 4,
             "latitude": 50 + key / 100, "longitude": 14}
            for key in (21, 22)
        ])
        self.sample(20, message="SPATEM", references=[
            {"kind": "intersection", "region": report["region"], "intersection_id": report["intersection_id"],
             "revision": 4, "signal_states": report["groups"]} for report in reports
        ])
        filters = {"message_type": "SPATEM"}
        self.assertEqual(self.archive.query(filters)["items"][0]["signal_intersections"], reports)
        self.assertEqual(self.archive.groups(filters)["items"][0]["signal_intersections"], reports)
        points = self.archive.map_points(filters)["items"]
        self.assertEqual({point["intersection_id"]: point["signal_intersections"] for point in points},
                         {21: [reports[0]], 22: [reports[1]]})

    def test_map_extent_includes_matches_beyond_cap_and_wraps_at_antimeridian(self):
        farthest = self.sample(1, locations=[{"role": "station", "latitude": 51, "longitude": -175}])
        for time in range(2, 503):
            self.sample(time, locations=[{"role": "station", "latitude": 50, "longitude": 175}])
        rows = self.archive.map_points({}, mode="observations")
        self.assertEqual((len(rows["items"]), rows["total"], rows["truncated"]), (500, 502, True))
        self.assertNotIn(farthest, [point["packet_id"] for point in rows["items"]])
        result = self.archive.map_points({}, mode="observations", extent_only=True)
        self.assertEqual(result["items"], [])
        self.assertEqual(result["extent"], {"south": 50, "west": 175, "north": 51, "east": -175})
        self.assertEqual(result["total"], 502)
        one = self.archive.map_points({"end_us": 2}, extent_only=True)
        self.assertEqual(one["extent"], {"south": 51, "west": -175, "north": 51, "east": -175})
        elsewhere = self.archive.map_points({}, bounds=[12, 49, 16, 51])
        self.assertEqual(elsewhere["items"], [])
        self.assertTrue(elsewhere["has_locations"])
        self.assertFalse(self.archive.map_points({"end_us": 1})["has_locations"])

    def test_map_groups_action_without_losing_receptions_or_resurrecting_old_update(self):
        position = [{"role": "event", "latitude": 50, "longitude": 14}]

        def action(time, reference, *, sequence=42, receiver="north", terminated=False, located=True):
            return self.sample(time, receiver=receiver, message="DENM", locations=position if located else [],
                               references=[{"kind": "denm_action", "originating_station_id": 321,
                                            "sequence_number": sequence, "reference_time": reference,
                                            "termination": "isCancellation" if terminated else None}])

        initial = action(10, 123)
        updated = action(12, 124)
        other = action(13, 125, sequence=43)
        south = action(14, 124, receiver="south")
        older = self.archive.map_points({"end_us": 12})["items"][0]
        current = self.archive.map_points({})["items"]
        self.assertEqual([point["packet_id"] for point in current], [south, other])
        self.assertEqual(older["marker_key"], current[0]["marker_key"])
        self.assertEqual((current[0]["denm_origin"], current[0]["denm_sequence"]), (321, 42))
        selected = self.archive.map_points({"receiver": "north"})["items"]
        self.assertEqual([point["packet_id"] for point in selected], [other, updated])
        action(15, 126, terminated=True, located=False)
        replay = action(16, 124)
        self.assertEqual([point["packet_id"] for point in self.archive.map_points({})["items"]], [other])
        self.assertEqual([point["packet_id"] for point in self.archive.map_points({}, mode="observations")["items"]],
                         [replay, south, other, updated, initial])
        history = self.archive.query({"denm_origin": 321, "denm_sequence": 42})["items"]
        self.assertEqual(len(history), 5)
        self.assertNotIn(other, [item["id"] for item in history])

    def test_live_mobile_age_does_not_prune_historical_observations(self):
        position = [{"role": "station", "latitude": 50, "longitude": 14}]
        mobile = self.sample(10, station_type=5, locations=position,
                             references=[{"kind": "cam_heading", "degrees": 81}])
        rsu = self.sample(11, station=456, station_type=15, locations=position)
        self.assertEqual([point["packet_id"] for point in self.archive.map_points({}, mobile_since=20)["items"]], [rsu])
        points = self.archive.map_points({}, mode="observations", mobile_since=20)["items"]
        self.assertEqual([point["packet_id"] for point in points], [rsu, mobile])
        self.assertEqual(points[-1]["heading"], 81)
        self.assertEqual(len(self.archive.map_points({})["items"]), 2)

    def test_large_ids_delete_cascade_backup_and_nonreuse(self):
        initial = self.sample(1)
        with sqlite3.connect(self.path) as connection:
            connection.execute("UPDATE sqlite_sequence SET seq = ? WHERE name = 'packets'", (2**53,))
        large = self.sample(2, message="MAPEM", locations=[{
            "role": "intersection", "latitude": 50, "longitude": 14, "region": 3, "intersection_id": 21,
        }], references=[{"kind": "intersection", "region": 3, "intersection_id": 21}])
        self.assertEqual(large, 2**53 + 1)
        self.assertEqual(self.archive.count_range(1, 3), 2)
        self.assertEqual(self.archive.delete_range(1, 3, limit=1), 1)
        self.assertIsNone(self.archive.detail(initial))
        self.assertEqual(self.archive.query({})["items"][0]["id"], large)
        backup_path = self.path.with_name("backup.sqlite3")
        self.archive.backup(backup_path)
        backup = Archive(backup_path)
        self.addCleanup(backup.close)
        self.assertEqual(backup.detail(large)["payload"], self.record(2)["payload"])
        self.assertEqual(self.archive.expire(3), 1)
        self.assertEqual(self.archive.map_points({})["items"], [])
        with sqlite3.connect(self.path) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM locations").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM packet_references").fetchone()[0], 0)
        self.assertGreater(self.sample(3), large)

    def test_delete_preview_excludes_late_arrivals_and_decode_of_deleted_packet(self):
        first, = self.archive.insert_many((self.record(2),))
        count, ceiling = self.archive.range_snapshot(0, 100)
        late, = self.archive.insert_many((self.record(3),))
        self.assertEqual((count, ceiling), (1, first))
        self.assertEqual(self.archive.delete_range(0, 100, max_id=ceiling), 1)
        self.assertFalse(self.archive.save_decode(first, {"state": "complete"}))
        self.assertTrue(self.archive.contains(late))

    def test_write_probe_and_newer_database_rejection(self):
        self.archive._db.execute("PRAGMA query_only = ON")
        with self.assertRaises(sqlite3.OperationalError):
            self.archive.write_probe()
        self.assertEqual(self.archive.query({})["items"], [])
        self.archive._db.execute("PRAGMA query_only = OFF")
        self.archive.write_probe()
        with sqlite3.connect(self.path) as connection:
            connection.execute("PRAGMA user_version = 999")
        with self.assertRaisesRegex(sqlite3.DatabaseError, "newer ITS-G5 Explorer"):
            Archive(self.path)

    def test_map_index_migration_preserves_existing_packets(self):
        self.path = Path(self.directory.name) / "legacy.sqlite3"
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:1]):
            self.open_archive()
            packet_id = self.sample(10)
            self.archive.close()
        self.open_archive()
        self.assertEqual(self.archive.detail(packet_id)["payload"], self.record(10)["payload"])
        self.assertEqual(self.archive.map_points({})["items"], [])
        self.assertEqual(self.archive._db.execute("PRAGMA user_version").fetchone()[0], len(_MIGRATIONS))

    def test_capture_trailer_migration_requeues_only_matching_failures(self):
        frame = next(payload for _, label, payload in fixtures() if label == "cam")
        captured = frame + bytes(range(8))
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:3]):
            self.path = Path(self.directory.name) / "before_capture_trailer.sqlite3"
            self.open_archive()
            packet_id, other_id = self.archive.insert_many((self.record(10, payload=captured), self.record(20)))
            self.archive.save_decode(packet_id, {
                "state": "malformed", "error": "unexpected_frame_trailer", "version": "1.0.0",
            })
            self.archive.save_decode(other_id, {"state": "malformed", "error": "truncated_mac", "version": "1.0.0"})
            self.archive.close()

        self.open_archive()
        pending, = self.archive.pending()
        self.assertEqual((pending["id"], pending["payload"]), (packet_id, captured))
        self.assertTrue(self.archive.save_decode(packet_id, decode(pending["payload"], include_tree=False)))
        recovered = self.archive.detail(packet_id)
        self.assertEqual((recovered["payload"], recovered["received_us"]), (captured, 10))
        self.assertEqual((recovered["state"], recovered["message_type"]), ("partial", "CAM"))
        self.assertEqual(encode_pcap([recovered])[40:], frame)
        self.assertEqual(self.archive.map_points({})["items"][0]["packet_id"], packet_id)
        self.assertEqual(self.archive.detail(other_id)["error"], "truncated_mac")
        self.archive.close()
        self.open_archive()
        self.assertEqual(self.archive.pending(), [])

    def test_signal_upgrade_refreshes_old_rows_after_new_captures(self):
        frames = {label: payload for _, label, payload in fixtures()}
        spat = frames["spatem"]
        captured = spat + bytes(range(12))
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:4]):
            self.path = Path(self.directory.name) / "before_signal_states.sqlite3"
            self.open_archive()
            old_spat, old_failure = self.archive.insert_many((self.record(10, payload=spat), self.record(20, payload=captured)))
            previous = decode(spat)
            for reference in previous["references"]:
                reference.pop("signal_states")
            self.archive.save_decode(old_spat, {**previous, "version": "1.0.1"})
            self.archive.save_decode(old_failure, {"state": "malformed", "error": "unexpected_frame_trailer", "version": "1.0.1"})
            self.archive.close()

        self.open_archive()
        self.assertEqual(self.archive.detail(old_spat)["state"], "complete")
        fresh, = self.archive.insert_many([self.record(30)])
        self.assertEqual([row["id"] for row in self.archive.pending()], [fresh])
        self.archive.save_decode(fresh, decode(self.record(30)["payload"]))
        refresh = self.archive.pending()
        self.assertEqual([row["id"] for row in refresh], [old_spat, old_failure])
        for row in refresh:
            self.archive.save_decode(row["id"], decode(row["payload"], include_tree=False))
        self.assertEqual(self.archive.pending(), [])
        self.assertEqual(self.archive.detail(old_failure)["payload"], captured)
        self.assertEqual(self.archive.detail(old_failure)["error"], "unrecognized_capture_trailer")
        self.assertTrue(all(row["signal_intersections"] for row in self.archive.query({"message_type": "SPATEM"})["items"]))
