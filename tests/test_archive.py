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
        reports = [{"region": 3, "intersection_id": key, "groups": groups, "index": index, "revision": 4}
                   for index, (key, groups) in enumerate(((21, stops), (22, greens), (23, stops)))]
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

    def test_prediction_upgrade_preserves_packet_bytes_and_restarts_pending_refresh(self):
        from tools.fixtures import frame, timed_spatem

        captured = frame(2004, timed_spatem())
        self.archive.close()
        self.path = Path(self.directory.name) / "before_prediction_index.sqlite3"
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:10]):
            self.open_archive()
            packets = self.archive.insert_many((self.record(10, payload=captured), self.record(20, payload=captured)))
            old = decode(captured, include_tree=False)
            old["version"] = "1.0.7"
            reference, = old["references"]
            reference.pop("signal_clock")
            state, = reference["signal_states"]
            state.pop("timing")
            state.pop("next_phase")
            for packet in packets:
                self.archive.save_decode(packet, old)
            before = encode_pcap([self.archive.detail(packet) for packet in packets])
            self.archive.close()

        self.open_archive()
        self.assertEqual(self.archive._db.execute("PRAGMA user_version").fetchone()[0], 11)
        pending = self.archive.pending()
        self.assertEqual([row["id"] for row in pending], list(packets))
        self.archive.save_decode(packets[0], decode(captured, include_tree=False))
        self.archive.close()
        self.open_archive()
        self.assertEqual([row["id"] for row in self.archive.pending()], [packets[1]])
        self.archive.save_decode(packets[1], decode(captured, include_tree=False))
        self.assertFalse(self.archive.pending())
        self.assertEqual(encode_pcap([self.archive.detail(packet) for packet in packets]), before)
        self.assertEqual(self.archive.receivers()[0]["packet_count"], 2)
        replay = self.archive.intersection_signals(packets[0], 0, 0, 21, None, 1, None)
        report, = replay["items"]
        point = self.archive.groups({"message_type": "SPATEM"})["items"][0]["signal_intersections"][0]
        self.assertEqual(report["clock"], point["clock"])
        self.assertEqual(report["groups"], point["groups"])
        self.assertEqual(report["groups"][0]["timing"]["likely_ms"], 12000)
        self.assertEqual(replay["cursor"], (10, packets[0]))

    def test_adjacent_report_seeks_across_gaps_and_keeps_scope(self):
        reference = {"kind": "intersection", "region": None, "intersection_id": 1, "revision": 4,
                     "signal_states": [{"group": 1, "phase": "stop-And-Remain"}]}
        def spat(at, **options):
            return self.sample(at, message="SPATEM", references=[options.pop("reference", reference)], **options)

        original = spat(60_000_000)
        tied = spat(60_000_000)
        spat(61_000_000, station=321)
        spat(62_000_000, receiver="south")
        spat(63_000_000, reference={**reference, "region": 0})
        spat(64_000_000, reference={**reference, "intersection_id": 2})
        distant = spat(180_000_000)

        def seek(at, packet, direction, end=200_000_000):
            return self.archive.adjacent_signal(original, 0, 60_000_000, end, None, (at, packet), direction)
        self.assertEqual(seek(60_000_000, original, "next")["packet_id"], tied)
        self.assertEqual(seek(60_000_000, tied, "next")["packet_id"], distant)
        self.assertEqual(seek(180_000_000, distant, "previous")["packet_id"], tied)
        self.assertIsNone(seek(60_000_000, original, "previous"))
        self.assertIsNone(seek(60_000_000, tied, "next", end=180_000_000))

    def test_cam_upgrade_preserves_captures_across_restarts_and_deletion(self):
        frames = {label: payload for _, label, payload in fixtures()}
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:5]):
            self.path = Path(self.directory.name) / "before_cam_motion.sqlite3"
            self.open_archive()
            records = [self.record(i, payload=payload) for i, payload in enumerate((
                frames["cam"], frames["cam"] + bytes(8), frames["spatem"], frames["denm"],
                frames["cam"], frames["cam"], b"broken", frames["cam"],
            ), start=10)]
            cam, partial, spat, denm, future, current, failed, fresh = self.archive.insert_many(records)
            for packet_id, record, version in zip(
                (cam, partial, spat, denm, future, current, failed), records,
                ("1.0.2", "1.0.0", "1.0.1", "1.0.2", "2.0.0", "1.0.3", "1.0.2"),
            ):
                old = decode(record["payload"], include_tree=False)
                old["references"] = [ref for ref in old["references"] if ref["kind"] != "cam_motion"]
                self.archive.save_decode(packet_id, {**old, "version": version})
            self.archive.close()

        self.open_archive()
        self.assertEqual(self.archive.stats()["packet_count"], len(records))
        self.assertEqual(self.archive.receivers()[0]["packet_count"], len(records))
        first, = self.archive.pending()
        self.assertEqual(first["id"], fresh)
        self.archive.save_decode(fresh, decode(first["payload"], include_tree=False))
        first, = self.archive.pending(1)
        self.assertEqual(first["id"], cam)
        self.archive.save_decode(cam, decode(first["payload"], include_tree=False))
        self.archive.close()
        self.open_archive()
        self.assertEqual([row["id"] for row in self.archive.pending()], [partial, spat])
        self.archive.delete_range(12, 13)
        self.assertFalse(self.archive.save_decode(spat, decode(frames["spatem"], include_tree=False)))
        row, = self.archive.pending()
        self.archive.save_decode(partial, decode(row["payload"], include_tree=False))
        self.assertEqual(self.archive.pending(), [])
        self.assertEqual(self.archive.stats()["packet_count"], len(records) - 1)
        self.assertEqual(self.archive.receivers()[0]["packet_count"], len(records))
        for packet_id, record in zip((cam, partial, spat, denm, future, current, failed, fresh), records):
            if packet_id != spat:
                archived = self.archive.detail(packet_id)
                self.assertEqual(archived["payload"], record["payload"])
                self.assertEqual(archived["received_us"], record["received_us"])
        for packet_id in (cam, partial, fresh):
            self.assertEqual([ref["kind"] for ref in self.archive.detail(packet_id)["references"]],
                             ["cam_heading", "cam_motion"])

    def test_cam_and_denm_summaries_follow_the_page_representative(self):
        frames = {label: payload for _, label, payload in fixtures()}
        records = [self.record(1772915200000000 + i, receiver, payload) for i, (receiver, payload) in enumerate((
            ("north", frames["cam"]), ("north", frames["cam"] + bytes(8)), ("south", frames["cam"]),
            ("north", frames["denm"]), ("north", frames["denm"]), ("north", frames["denm"]),
        ))]
        ids = self.archive.insert_many(records)
        for packet_id, record in zip(ids, records):
            result = decode(record["payload"], include_tree=False)
            if packet_id == ids[0]:
                result["references"] = [{"kind": "cam_heading", "degrees": 360}]
            elif packet_id == ids[2]:
                result["references"][0]["degrees"] = 0
                result["references"][1]["speed_cms"] = 0
            elif packet_id == ids[4]:
                result["references"][0].update(sequence_number=78, cause_code=91, subcause_code=3)
            elif packet_id == ids[5]:
                result["references"][0].update(termination="isCancellation", cause_code=None, subcause_code=None)
                result["locations"] = []
            self.archive.save_decode(packet_id, result)

        all_rows = {row["id"]: row for row in self.archive.query({})["items"]}
        self.assertNotIn("cam", all_rows[ids[0]])
        self.assertEqual(all_rows[ids[1]]["cam"], {"speed_cms": 650, "heading_deg": 81, "drive_direction": "forward"})
        self.assertEqual(all_rows[ids[2]]["cam"]["speed_cms"], 0)
        self.assertEqual(all_rows[ids[3]]["denm"]["valid_until_us"], 1772915315000000)
        self.assertIsNone(all_rows[ids[5]]["denm"]["cause_code"])
        self.assertIsNone(all_rows[ids[5]]["denm"]["valid_until_us"])
        for row in self.archive.groups({})["items"]:
            key = row["message_type"].lower()
            self.assertEqual(row[key], all_rows[row["id"]][key])
        for mode in ("latest", "observations"):
            points = self.archive.map_points({}, mode=mode)["items"]
            for point in points:
                row = all_rows[point["packet_id"]]
                key = row["message_type"].lower()
                self.assertEqual(point.get(key), row.get(key))
                self.assertEqual(point["heading"], row.get("cam", {}).get("heading_deg"))
            self.assertIn(ids[4], [point["packet_id"] for point in points])
            self.assertEqual(ids[3] in [point["packet_id"] for point in points], mode == "observations")

    def test_cam_trails_follow_visible_anchors_and_keep_receivers_separate(self):
        second = 1_000_000
        base = 100 * second

        def cam(time, lon, *, receiver="north", station=123, station_type=5):
            return self.sample(base + time * second, receiver=receiver, station=station, station_type=station_type,
                               locations=[{"role": "station", "latitude": 50, "longitude": lon}])

        # Insertion order differs from time order, and a sample before the viewport is still useful.
        cam(3, 14.001)
        cam(1, 13.999)
        cam(2, 14.000)
        cam(1, 14.010, receiver="south")
        cam(2, 14.011, receiver="south")
        cam(1, 14.005, station=0)
        cam(2, 14.006, station=0)
        cam(1, 14.003, station=7, station_type=15)
        cam(2, 14.004, station=7, station_type=15)
        bounds = [14, 49, 14.02, 51]
        for mode in ("latest", "observations"):
            page = self.archive.map_points({}, bounds=bounds, mode=mode, cam_trails=True)
            self.assertEqual([(t["receiver"], t["station_id"]) for t in page["trails"]],
                             [("north", 123), ("north", 0), ("south", 123)])
            self.assertEqual(page["trails"][0]["segments"], [[(50, 13.999), (50, 14.0), (50, 14.001)]])
            self.assertFalse(page["trails_truncated"])

        self.assertEqual(self.archive.map_points({}, bounds=bounds, mobile_since=base + 4 * second,
                                                 cam_trails=True)["trails"], [])
        paused = self.archive.map_points({"receiver": "north", "station_id": 123, "end_us": base + 3 * second},
                                         bounds=bounds, cam_trails=True)
        self.assertEqual(paused["trails"][0]["segments"], [[(50, 13.999), (50, 14.0)]])
        historical = self.archive.map_points({"start_us": base + 2 * second}, bounds=bounds, cam_trails=True)
        self.assertEqual(historical["trails"][0]["segments"], [[(50, 14.0), (50, 14.001)]])
        # A later same-time packet outside this viewport cannot extend the displayed anchor.
        cam(3, 14.0013)
        visible = self.archive.map_points({"station_id": 123, "receiver": "north"}, mode="observations",
                                          bounds=[14.0009, 49, 14.0011, 51], cam_trails=True)
        self.assertEqual(visible["trails"][0]["segments"], [[(50, 13.999), (50, 14.0), (50, 14.001)]])

    def test_cam_trail_splits_and_wraps(self):
        def cam(time, lon, station_type=5):
            positions = [] if lon is None else [{"role": "station", "latitude": 0, "longitude": lon}]
            self.sample(time * 1_000_000, station_type=station_type, locations=positions)

        cam(0, 179.9988)  # More than 30 seconds before the anchor.
        cam(1, 179.999)
        cam(2, 179.9997)
        cam(3, -179.9997)
        cam(4, -179.9997)
        cam(9, -179.9996)  # Recent duplicate keeps this segment continuous.
        cam(10, None)
        cam(11, -179.9995)
        cam(12, -179.9994)
        cam(12, -179.99935)  # Conflicting same-time coordinates split the segment.
        cam(13, -179.9993)
        cam(14, -179.9992, station_type=6)
        cam(15, -179.9991)
        cam(16, 179)  # Implausible jump.
        cam(17, 179.0001)
        cam(26, 179.0002)  # Sender reappears after a gap.
        cam(31, 179.0002)
        cam(32, 179.0003)
        trails = self.archive.map_points({}, bounds=[178, -10, -178, 10], cam_trails=True)["trails"]
        self.assertEqual(trails[0]["segments"], [
            [(0, 179.9997), (0, -179.9997), (0, -179.9996)],
            [(0, -179.9995), (0, -179.9994)],
            [(0, -179.99935), (0, -179.9993)],
            [(0, 179), (0, 179.0001)],
            [(0, 179.0002), (0, 179.0003)],
        ])

    def test_cam_trail_caps_and_disabled_queries(self):
        def cam(time, station, lon):
            return self.sample(time, station=station, station_type=5,
                               locations=[{"role": "station", "latitude": 50, "longitude": lon}])

        for station in range(21):
            cam(0, station, 14)
            cam(1_000_000 + station, station, 14.0001)
        for point in range(300):
            cam(1_000_100 + point, 20, 14.0001 + point * 0.0000001)

        bounds = [13, 49, 15, 51]
        statements = []
        self.archive._db.set_trace_callback(statements.append)
        self.addCleanup(self.archive._db.set_trace_callback, None)
        for options in ({"bounds": bounds}, {"cam_trails": True},
                        {"cam_trails": True, "bounds": bounds, "extent_only": True}):
            self.assertNotIn("trails", self.archive.map_points({}, **options))
        self.assertEqual(self.archive.map_points({"message_type": "DENM"}, bounds=bounds, cam_trails=True)["trails"], [])
        self.assertFalse(any("LEFT JOIN locations l ON" in sql for sql in statements))
        page = self.archive.map_points({}, bounds=bounds, cam_trails=True)
        self.assertEqual(len([s for s in statements if "LEFT JOIN locations l ON" in s]), 20)
        self.assertEqual(len(page["trails"]), 20)
        self.assertTrue(page["trails_truncated"])
        self.assertFalse(page["truncated"])
        self.assertNotIn(0, [t["station_id"] for t in page["trails"]])
        self.assertTrue(self.archive.map_points({"station_id": 20}, bounds=bounds, cam_trails=True)["trails_truncated"])
        self.assertFalse(self.archive.map_points({"station_id": 0}, bounds=bounds, cam_trails=True)["trails_truncated"])

    def test_mapem_v6_upgrade_preserves_packets_and_reference_indexes(self):
        from tools.fixtures import _mapem, frame

        self.archive.close()
        self.path.unlink()
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:6]):
            self.open_archive()
        payload = frame(2003, _mapem(multiple=True))
        result = decode(payload, include_tree=False)
        old, missing, failed, latest, deleted = self.archive.insert_many([
            self.record(at, payload=payload) for at in range(10, 15)
        ])
        for packet in (old, missing, failed, deleted):
            self.archive.save_decode(packet, {**result, "version": "1.0.3"})
        self.archive.save_decode(failed, {"message_type": "MAPEM", "version": "1.0.3", "state": "malformed"})
        self.archive.delete_range(14, 15)
        self.archive.close()
        self.open_archive()
        assert [row["id"] for row in self.archive.pending()] == [latest]
        self.archive.save_decode(latest, result)
        assert [row["id"] for row in self.archive.pending()] == [old, missing]
        self.archive.save_decode(old, result)
        self.archive.close()
        self.open_archive()
        assert [row["id"] for row in self.archive.pending()] == [missing]
        self.archive.save_decode(missing, {**result, "locations": result["locations"][1:]})
        assert self.archive.pending() == []
        assert self.archive.detail(old)["payload"] == self.archive.detail(missing)["payload"] == payload
        assert self.archive.detail(deleted) is None
        assert len(self.archive.detail(missing)["references"]) == 2
        filtered = {"ids": [missing]}
        assert len(self.archive.query(filtered)["items"][0]["mapem"]) == 2
        assert len(self.archive.groups(filtered)["items"][0]["mapem"]) == 2
        for mode in ("latest", "observations"):
            point, = self.archive.map_points(filtered, mode=mode)["items"]
            assert point["mapem"][0]["index"] == 1
            assert point["mapem"][0]["intersection_id"] == 2502

    def test_signal_window_historical_matching_paginates_and_checks_topology(self):
        from tools.fixtures import _mapem, _spatem, frame, replay_frames

        def store(at, payload, receiver="north", publisher=None):
            packet, = self.archive.insert_many([self.record(at, receiver, payload)])
            result = decode(payload, include_tree=False)
            self.archive.save_decode(packet, result if publisher is None else {**result, "station_id": publisher})
            return packet

        start = 10_000_000
        geometry, red, green, changed, changed_signal = [
            store(start + offset, payload) for offset, payload in zip((0, 0, 100, 200, 300), replay_frames(), strict=True)
        ]
        other = store(start + 50, frame(2003, _mapem(group=5)), receiver="south")
        duplicate_time = store(start + 300, frame(2003, _mapem(revision=5, group=3)))
        next_signal = store(start + 300, frame(2004, _spatem(revision=5, group=3)))
        conflict = store(start + 310, frame(2003, _mapem(revision=5, group=2)), publisher=50)
        unresolved = store(start + 320, frame(2004, _spatem(revision=5, group=3, station=85)))
        later = store(start + 500, frame(2003, _mapem(revision=5, group=3)), publisher=50)
        page = self.archive.intersection_signals(geometry, 0, start, start + 350, None, 2, None)
        assert page["senders"] == [85, 12310] and page["items"] == []
        page = self.archive.intersection_signals(geometry, 0, start, start + 350, 12310, 2, None)
        assert [row["packet_id"] for row in page["items"]] == [red, green]
        assert [row["source"]["packet_id"] for row in page["items"]] == [geometry, geometry]
        page = self.archive.intersection_signals(geometry, 0, start, start + 350, 12310, 2, page["cursor"])
        assert [row["packet_id"] for row in page["items"]] == [changed_signal, next_signal]
        assert [row["source"]["packet_id"] for row in page["items"]] == [changed, duplicate_time]
        assert page["items"][0]["source"]["layout_key"] != page["items"][1]["source"]["layout_key"]
        page = self.archive.intersection_signals(unresolved, 0, start, start + 600, None, 500, None)
        report, = page["items"]
        assert report["packet_id"] == unresolved and "disagree" in report["reason"]
        assert self.archive.intersection_signals(geometry, 1, start, start + 600, 12310, 500, None)["items"] == []
        self.archive.delete_range(start + 200, start + 201)
        after = self.archive.intersection_signals(geometry, 0, start, start + 350, 12310, 500, None)["items"]
        assert next(row for row in after if row["packet_id"] == changed_signal).get("source") is None
        assert all(candidate not in [row.get("source", {}).get("packet_id") for row in after] for candidate in (other, conflict, later))

    def test_beacon_upgrade_preserves_packet_and_makes_it_filterable(self):
        from tools.fixtures import beacon_frame, frame

        self.archive.close()
        self.path.unlink()
        with patch("custom_components.its_g5.archive._MIGRATIONS", _MIGRATIONS[:7]):
            self.open_archive()
        payload = beacon_frame() + bytes(range(8))
        other_raw = frame(65535, b"\x00\xff\x00")
        packet, unrelated = self.archive.insert_many((self.record(10, payload=payload),
                                                       self.record(11, payload=other_raw)))
        self.archive.save_decode(packet, {"version": "1.0.4", "state": "unsupported", "error": "unsupported_transport"})
        self.archive.save_decode(unrelated, {"version": "1.0.4", "state": "unsupported", "error": "unsupported_btp_port"})
        self.archive.close()
        self.open_archive()
        pending = self.archive.pending()
        self.assertEqual([row["id"] for row in pending], [packet, unrelated])
        for row in pending:
            self.archive.save_decode(row["id"], decode(row["payload"], include_tree=False))
        self.assertEqual(self.archive.pending(), [])
        filtered = {"message_type": "BEACON"}
        self.assertEqual([row["id"] for row in self.archive.query(filtered)["items"]], [packet])
        self.assertEqual([row["id"] for row in self.archive.groups(filtered)["items"]], [packet])
        self.assertEqual(self.archive.detail(packet)["payload"], payload)
        self.assertEqual(self.archive.detail(packet)["received_us"], 10)
        self.assertEqual(self.archive.detail(unrelated)["error"], "unsupported_btp_port")
        self.assertEqual(self.archive.detail(unrelated)["payload"], other_raw)

    def test_full_cam_trail_pages_entire_period_and_resumes_at_overlapping_sample(self):
        second = 1_000_000

        def cam(time, lon, *, receiver="north", station=123, station_type=5):
            return self.sample(time * second, receiver=receiver, station=station, station_type=station_type,
                               locations=[] if lon is None else [
                                   {"role": "station", "latitude": 50, "longitude": lon},
                               ])

        for index in range(310):
            cam(index, 14 + index / 100_000)
        cam(310, None)
        cam(311, 14.00311)
        anchor = cam(312, 14.00312)
        cam(311, 14.00311, receiver="south")
        cam(313, 14.00313, station=124)
        cam(315, 14.00315)
        roadside = cam(316, 14.00316, station_type=15)
        with self.assertRaises(ValueError):
            self.archive.cam_trail(roadside, 2 * second, 314 * second)
        with self.assertRaises(ValueError):
            self.archive.cam_trail(anchor, 2 * second, 314 * second, cursor=(3 * second, anchor))

        first = self.archive.cam_trail(anchor, 2 * second, 314 * second, limit=300)
        self.assertEqual(len(first["segments"][0]), 300)
        self.assertEqual(first["segments"][0][0], (50, 14.00002))
        self.assertEqual(first["segments"][0][-1], (50, 14.00301))
        # A late reception in the same interval belongs to the next snapshot.
        cam(313, 14.00313)
        rest = self.archive.cam_trail(anchor, 2 * second, 314 * second, limit=300,
                                      cursor=first["cursor"], snapshot_id=first["snapshot_id"])
        self.assertIsNone(rest["cursor"])
        self.assertEqual(rest["segments"][0][0], first["segments"][0][-1])
        self.assertEqual(rest["segments"][0][-1], (50, 14.00309))
        self.assertEqual(rest["segments"][1], [(50, 14.00311), (50, 14.00312)])
        self.assertEqual(self.archive.cam_trail(anchor, 312 * second, 314 * second)["segments"],
                         [[(50, 14.00312), (50, 14.00313)]])

    def test_full_cam_trail_handles_gaps_and_identical_timestamps_at_the_page_boundary(self):
        def cam(time, longitude):
            return self.sample(time * 1_000_000, station_type=5, locations=[] if longitude is None else [
                {"role": "station", "latitude": 0, "longitude": longitude},
            ])

        first_id = cam(1, 179.9998)
        cam(2, 179.9999)
        cam(2, None)
        cam(2, -179.9999)
        cam(3, -179.9998)
        cursor = snapshot = None
        segments = []
        while True:
            page = self.archive.cam_trail(first_id, 0, 4_000_000, limit=2, cursor=cursor, snapshot_id=snapshot)
            segments.extend(page["segments"])
            cursor, snapshot = page["cursor"], page["snapshot_id"]
            if not cursor:
                break
        self.assertEqual(segments, [[(0, 179.9998), (0, 179.9999)], [(0, -179.9999), (0, -179.9998)]])
