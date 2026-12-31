"""Verify opt-in classification, archive reconciliation and DENM replay handling."""

from __future__ import annotations

import sqlite3
import time

import pytest

from custom_components.its_g5.archive import Archive, _MIGRATIONS
from custom_components.its_g5.decoder import decode
from custom_components.its_g5.native_locations import DAY_US, SECOND_US, Locations, its_time_us
from custom_components.its_g5.settings import normalize_settings
from tools.fixtures import native_fixtures


@pytest.fixture
def clock():
    return time.time_ns() // 1_000


@pytest.fixture
def enabled():
    return normalize_settings({}, {"native_map_enabled": True})


@pytest.fixture
def samples(clock):
    return {label: (receiver, payload) for receiver, label, payload in native_fixtures(clock)}


def item(samples, label, received, number, namespace="test-feed"):
    receiver, payload = samples[label]
    return ({"receiver": receiver, "topic": f"{namespace}/its/{receiver}/packet", "id": number,
             "received_us": received, "payload": payload}, decode(payload, include_tree=False))


def stored(archive, samples, label, received, namespace="test-feed"):
    row, result = item(samples, label, received, 0, namespace)
    packet_id, = archive.insert_many([row])
    assert archive.save_decode(packet_id, result)
    return packet_id


def test_settings_are_opt_in_and_checked():
    settings = normalize_settings({}, {})
    assert not settings["native_map_enabled"] and not settings["native_map_mobile"]
    assert settings["native_map_rsus"] and settings["native_map_intersections"] and settings["native_map_hazards"]
    assert (settings["native_map_infrastructure_days"], settings["native_map_mobile_minutes"],
            settings["native_map_limit"]) == (30, 5, 100)
    for invalid in (
        {"native_map_enabled": 1}, {"native_map_rsus": "true"}, {"native_map_hazards": None},
        {"native_map_infrastructure_days": 91}, {"native_map_mobile_minutes": 0}, {"native_map_limit": True},
        {"native_map_limit": 501},
    ):
        with pytest.raises(ValueError, match="invalid_native_map"):
            normalize_settings(settings, invalid)


def test_native_candidate_types_receiver_dedup_and_limit(enabled, samples, clock):
    locations = Locations(enabled)
    for number, label in enumerate(("rsu", "rsu-repeat", "mapem", "spatem", "mobile", "positionless", "hazard"), 1):
        locations.observe(*item(samples, label, clock + number, number), clock)
    desired, status = locations.selected(clock)
    assert status["counts"] == {"rsu": 1, "intersection": 2, "mobile": 0, "hazard": 1}
    assert status["omitted"] == 0
    assert desired["rsu", "12310"].packet_id == 2
    assert {"3:2501", "3:2502"} <= {key for kind, key in desired if kind == "intersection"}
    assert [marker.cause for marker in desired.values() if marker.kind == "hazard"] == [3]
    enabled["native_map_limit"] = 1
    desired, status = locations.selected(clock)
    assert [kind for kind, _ in desired] == ["hazard"]
    assert status["omitted"] == 3


def test_mobile_is_optional_and_expires_without_incoming_packets(enabled, samples, clock):
    enabled["native_map_mobile"] = True
    locations = Locations(enabled)
    for number, label in enumerate(("mobile", "mobile-update", "mobile-other"), 1):
        locations.observe(*item(samples, label, clock + number, number), clock)
    desired, status = locations.selected(clock)
    assert status["counts"]["mobile"] == 2
    assert {marker.packet_id for marker in desired.values()} == {2, 3}
    assert all(marker.public_id is None for marker in desired.values())
    assert locations.selected(clock + 300 * SECOND_US + 5)[0] == {}


def test_infrastructure_conflict_is_omitted_and_isolated_by_region_or_sender(enabled, samples, clock):
    locations = Locations(enabled)
    row, first = item(samples, "mapem", clock, 1)
    first_geometry = first["locations"][0]
    locations.observe(row, first, clock)
    row["id"] = 2
    row["received_us"] += 1
    later = {**first, "locations": [{**first_geometry, "latitude": 51.5, "revision": 5}]}
    locations.observe(row, later, clock)
    active, status = locations.selected(clock)
    assert ("intersection", "3:2501") not in active
    assert ("intersection", "3:2502") in active
    assert status["omitted"] == 1
    # A missing region does not collapse unrelated senders onto the same MAPEM ID.
    later["locations"][0]["region"] = None
    locations.observe(row, later, clock)
    row["id"] = 3
    locations.observe(row, {**later, "station_id": 321}, clock)
    active, _ = locations.selected(clock)
    assert ("intersection", "12310::2501") in active and ("intersection", "321::2501") in active
    later["locations"][0]["region"] = 4
    locations.observe(row, later, clock)
    assert ("intersection", "4:2501") in locations.selected(clock)[0]


def test_denm_expiry_is_from_detection_not_reception(enabled, samples, clock):
    locations = Locations(enabled)
    initial, alert = item(samples, "hazard", clock, 1)
    duplicate = {**initial, "received_us": clock + 50 * SECOND_US, "id": 2}
    locations.observe(initial, alert, clock)
    locations.observe(duplicate, alert, duplicate["received_us"])
    action = alert["references"][0]
    assert action["validity_duration"] == 600
    expires = its_time_us(action["detection_time"]) + 600 * SECOND_US
    desired = locations.selected(expires - 1)[0]
    assert next(iter(desired.values())).expires_us == expires
    assert not locations.selected(expires)[0]
    assert its_time_us(94_694_401_000) == 1_167_609_600_000_000  # 2007-01-01 per ETSI CDD


def test_cancel_without_position_and_out_of_order_replay(enabled, samples, clock):
    locations = Locations(enabled)
    alert = item(samples, "hazard", clock, 1)
    locations.observe(*alert, clock)
    changed = item(samples, "hazard-update", clock + 1, 2)
    locations.observe(*changed, clock)
    desired = locations.selected(clock)[0]
    assert len(desired) == 1 and next(iter(desired.values())).packet_id == 2
    ended = item(samples, "hazard-end", clock + 2, 3)
    assert ended[1]["locations"] == []
    assert locations.observe(*ended, clock)
    assert locations.selected(clock)[0] == {}
    locations.observe({**alert[0], "id": 4, "received_us": clock + 100}, alert[1], clock + 100)
    assert locations.selected(clock + 100)[0] == {}
    # Replay of a cancelled alert even with an equal reference time is suppressed.
    alert[1]["references"][0]["reference_time"] = ended[1]["references"][0]["reference_time"]
    locations.observe({**alert[0], "id": 5, "received_us": clock + 200}, alert[1], clock + 200)
    assert locations.selected(clock + 200)[0] == {}


def test_seed_uses_retained_metadata_reconciles_receivers_and_excludes_lab(tmp_path, enabled, samples, clock):
    archive = Archive(tmp_path / "archive.sqlite3")
    try:
        stored(archive, samples, "rsu", clock - 10)
        stored(archive, samples, "rsu-repeat", clock - 9)
        stored(archive, samples, "mapem", clock - 8)
        stored(archive, samples, "hazard", clock - 7, "lab")
        stored(archive, samples, "spatem", clock - 6)
        selected, status = archive.native_locations(enabled, clock).selected(clock)
        assert len(selected) == 3
        assert status["counts"] == {"hazard": 0, "rsu": 1, "intersection": 2, "mobile": 0}
        assert selected["rsu", "12310"].received_us == clock - 9
        south = {**enabled, "receivers": ["fixture-south"]}
        selected = archive.native_locations(south, clock).selected(clock)[0]
        assert list(selected) == [("rsu", "12310")]
        assert archive.delete_range(clock - 9, clock - 8) == 1
        assert archive.native_locations(south, clock).selected(clock)[0] == {}
        assert archive.native_locations(enabled, clock + 30 * DAY_US).selected(clock + 30 * DAY_US)[0] == {}
    finally:
        archive.close()


def test_deleted_termination_suppresses_replay_after_database_restart(tmp_path, enabled, samples, clock):
    path = tmp_path / "archive.sqlite3"
    archive = Archive(path)
    try:
        alert_id = stored(archive, samples, "hazard", clock - 4)
        stored(archive, samples, "hazard-end", clock - 3)
        assert archive.native_locations(enabled, clock).selected(clock)[0] == {}
        assert archive.delete_range(clock - 3, clock - 2) == 1
    finally:
        archive.close()
    archive = Archive(path)
    try:
        stored(archive, samples, "hazard", clock - 1)
        assert archive.native_locations(enabled, clock).selected(clock)[0] == {}
        assert archive.detail(alert_id)["payload"] == samples["hazard"][1]
    finally:
        archive.close()


def test_deleted_duplicate_does_not_remove_later_retained_copy(tmp_path, enabled, samples, clock):
    archive = Archive(tmp_path / "archive.sqlite3")
    try:
        stored(archive, samples, "hazard", clock - 4)
        newest = stored(archive, samples, "hazard", clock - 3)
        assert archive.delete_range(clock - 4, clock - 3) == 1
        active = archive.native_locations(enabled, clock).selected(clock)[0]
        assert next(iter(active.values())).packet_id == newest
        assert archive.delete_range(clock - 3, clock - 2) == 1
        stored(archive, samples, "hazard", clock - 1)
        assert archive.native_locations(enabled, clock).selected(clock)[0] == {}
    finally:
        archive.close()


def test_native_migration_preserves_existing_packet_bytes(tmp_path, enabled, clock):
    path = tmp_path / "archive.sqlite3"
    with sqlite3.connect(path) as old:
        old.executescript("\n".join(_MIGRATIONS[:2]) + "\nPRAGMA user_version=2;")
        old.execute("INSERT INTO receivers(receiver) VALUES ('old')")
        old.execute("""
            INSERT INTO packets(receiver, topic, received_us, payload, byte_length, state, message_type, station_id)
            VALUES ('old', 'its/old/packet', ?, X'00FF', 2, 'complete', 'DENM', 42)
        """, (clock,))
        old.execute("""INSERT INTO packet_references(packet_id, ordinal, kind, fields)
            VALUES (1, 0, 'denm_action', '{"kind":"denm_action","originating_station_id":42,"sequence_number":5}')""")
    archive = Archive(path)
    try:
        assert archive.detail(1)["payload"] == b"\x00\xff"
        assert archive.native_locations(enabled, clock).selected(clock)[0] == {}
    finally:
        archive.close()
