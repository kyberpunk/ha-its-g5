"""IVIM fixtures use original synthetic reports and placeholder provider data."""
import json

import pytest

from custom_components.its_g5.decoder import decode
from tools.fixtures import _signed_frame, common_payload, frame, ivim_frame


@pytest.mark.parametrize("status", [0, 2])
def test_ivim_facilities(status):
    raw = ivim_frame(status=status)
    direct = decode(raw)
    signed = decode(_signed_frame(common_payload(2006, raw[78:]), False))
    for result, security in [(direct, "unsigned"), (signed, "signed_unverified")]:
        assert (result["state"], result["message_type"], result["message_id"]) == ("complete", "IVIM", 6)
        assert result["security"] == security
        assert json.loads(json.dumps(result, allow_nan=False)) == result
    for extra in (bytes(8), bytes(12)):
        trailer = decode(raw + extra)
        assert (trailer["state"], trailer["error"], trailer["frame_length"]) == (
            "partial", "unrecognized_capture_trailer", len(raw),
        )


def test_ivim_uninterpretable_facilities():
    data = ivim_frame()[78:]
    cases = [
        (frame(2006, data[:5]), None, "truncated_its_pdu_header"),
        (frame(2006, data[:6]), "IVIM", "invalid_ivim_uper"),
        (frame(2006, b"\x01" + data[1:]), "IVIM", "unsupported_facilities_version"),
        (frame(2006, b"\x02\x02" + data[2:]), "CAM", "btp_message_id_mismatch"),
        (frame(6000, data), None, "unsupported_btp_port"),
        (frame(2006, data + b"\x00"), "IVIM", "unexpected_ivim_trailer"),
    ]
    for raw, kind, error in cases:
        for include_tree in (True, False):
            result = decode(raw, include_tree=include_tree)
            assert (result["message_type"], result["error"]) == (kind, error)
            assert result["locations"] == result["references"] == []


def _interpret(value):
    from tools.fixtures import ivim_value

    raw = ivim_frame(value if value is not None else ivim_value())
    full = decode(raw)
    compact = decode(raw, include_tree=False)
    assert full["state"] in ("partial", "complete"), full["error"]
    assert full["references"] == compact["references"]
    assert full["locations"] == compact["locations"]
    for result in (full, compact):
        assert json.loads(json.dumps(result, allow_nan=False)) == result
    return full["references"][0], full["ivim_detail"]


def test_ivim_projects_lane_specific_signs_and_original_text():
    from copy import deepcopy
    from tools.fixtures import ivim_value

    value = ivim_value(timestamp=700_000_000_000)
    containers = value["ivi"]["optional"]
    _, parts = containers[1]
    other = deepcopy(parts[0])
    other.update(applicableLanes=[0, 3], direction=1, driverCharacteristics=1, laneStatus=1)
    other["roadSignCodes"][0]["code"][1]["value"] = 60
    parts.append(other)
    containers.insert(0, ("tc", [{
        "data": b"\x00\xff", "relevanceZoneIds": [1],
        "text": [{"language": (12, 10), "textContent": "<b>Příliš žluťoučký kůň</b>"}],
    }]))
    summary, detail = _interpret(value)
    assert summary["country"] == "0001111011"
    assert summary["timestamp_us"] == 1_772_915_195_000_000
    assert "valid_from" not in summary
    assert summary["item"]["maximum"] == 80
    assert summary["conflicting_speeds"] and summary["speeds_vary_by_lane"]
    assert detail["locations"] == [{"role": "ivi_reference", "latitude": 50.1234567,
                                     "longitude": 14.456789, "index": 1}]
    assert detail["containers"][0]["parts"][0]["text"] == [
        {"language": "0000001100", "textContent": "<b>Příliš žluťoučký kůň</b>"},
    ]
    first, second = detail["containers"][2]["parts"]
    assert first["text"][0]["textContent"] == "Práce na silnici"
    assert first["signs"][0]["conditions"] is False
    assert second["signs"][0]["conditions"] is True
    assert second["applicableLanes"] == [0, 3]


@pytest.mark.parametrize("class_,number,option,unit,expected", [
    (2, 14, 0, 0, "speed"), (2, 17, 2, 0, "end_speed"), (2, 14, 1, 0, "sign"),
    (2, 14, 0, 2, "sign"), (2, 16, 0, 0, "sign"), (3, 7, 0, 1, "speed"),
])
def test_ivim_vienna_sign_requires_matching_context(class_, number, option, unit, expected):
    from tools.fixtures import ivim_value

    value = ivim_value()
    sign = value["ivi"]["optional"][1][1][0]["roadSignCodes"][0]["code"][1]
    sign.update(roadSignClass=class_, roadSignCode=number, vcOption=option, unit=unit)
    _, detail = _interpret(value)
    result = detail["containers"][1]["parts"][0]["signs"][0]
    assert result["category"] == expected
    assert ("maximum" in result or "minimum" in result) == (expected == "speed")


@pytest.mark.parametrize("nature,serial,fields,expected", [
    (5, 57, {"speedLimitMax": 80}, {"maximum": 80}),
    (7, 95, {"speedLimitMin": 40}, {"minimum": 40}),
    (5, 57, {"speedLimitMin": 40, "speedLimitMax": 80}, {"minimum": 40, "maximum": 80}),
    (5, 57, {}, {}),
    (5, 57, {"speedLimitMin": 90, "speedLimitMax": 80}, {}),
    (1, 1, {"speedLimitMax": 80}, {}),
    (6, 14, {"speedLimitMax": 80}, {}),
])
def test_ivim_iso_speed_attributes(nature, serial, fields, expected):
    from tools.fixtures import ivim_value

    value = ivim_value()
    part = value["ivi"]["optional"][1][1][0]
    part["roadSignCodes"][0]["code"] = ("iso14823", {
        "pictogramCode": {"serviceCategoryCode": ("trafficSignPictogram", "regulatory"),
                          "pictogramCategoryCode": {"nature": nature, "serialNumber": serial}},
        "attributes": [("spe", {"unit": 1, **fields})],
    })
    _, detail = _interpret(value)
    sign, = detail["containers"][1]["parts"][0]["signs"]
    assert {key: sign[key] for key in ("minimum", "maximum") if key in sign} == expected
    assert sign["speed_attributes"][0]["unit"] == "mph"


def _conditional_ivim():
    from tools.fixtures import ivim_value

    value = ivim_value()
    sign = value["ivi"]["optional"][1][1][0]["roadSignCodes"][0]["code"][1]
    sign["validity"] = [{"hourMinutes": {
        "timeRangeStartTime": {"hours": 8, "mins": 0},
        "timeRangeEndTime": {"hours": 17, "mins": 0},
    }}]
    return value


def test_vienna_sign_validity_marks_speed_limit_as_conditional():
    summary, detail = _interpret(_conditional_ivim())
    assert summary["item"]["conditions"] is True
    sign, = detail["containers"][1]["parts"][0]["signs"]
    assert sign["conditions"] is True
    assert sign["code"]["validity"][0]["hourMinutes"]["timeRangeStartTime"]["hours"] == 8


def test_custom_catalogue_keeps_speed_attributes_without_assigning_sign_meaning():
    from tools.fixtures import ivim_value

    value = ivim_value()
    entry = value["ivi"]["optional"][1][1][0]["roadSignCodes"][0]
    entry["code"] = ("anyCatalogue", {
        "owner": value["ivi"]["mandatory"]["serviceProviderId"],
        "version": 1, "pictogramCode": 14,
        "attributes": [("spe", {"unit": 1, "speedLimitMin": 40, "speedLimitMax": 65})],
    })
    summary, detail = _interpret(value)
    assert summary["item"]["category"] == "text"
    sign, = detail["containers"][1]["parts"][0]["signs"]
    assert sign["category"] == "sign"
    assert sign["speed_attributes"] == [{"unit_code": 1, "unit": "mph", "minimum": 40, "maximum": 65}]


def test_ivim_invalid_positions_times_and_unknown_containers():
    from custom_components.its_g5.decoder import _position
    from custom_components.its_g5.ivim import project_ivim
    from tools.fixtures import ivim_value

    value = ivim_value()
    glc = value["ivi"]["optional"][0][1]
    glc["referencePosition"]["latitude"] = 900_000_001
    value["ivi"]["optional"] = [("glc", glc), ("_ext_10", b"\x00\x01")]
    summary, detail = _interpret(value)
    assert "item" not in summary
    assert detail["locations"] == []
    assert [container["type"] for container in detail["containers"]] == ["glc", "_ext_10"]
    value["ivi"]["mandatory"].update(iviStatus=7, validFrom=-1)
    summary, _, _ = project_ivim(value["ivi"], full=False, position=_position)
    assert summary["status"] == "unknown"
    assert summary["valid_from"] == -1 and "valid_from_us" not in summary


def _archive_row(archive, raw, receive, receiver="front"):
    row = {"payload": raw, "receiver": receiver, "received_us": receive, "topic": f"its/{receiver}/packet"}
    packet, = archive.insert_many([row])
    return packet


def test_upgrade_refreshes_existing_ivim_conditions(tmp_path, monkeypatch):
    from custom_components.its_g5 import archive as module

    path = tmp_path / "archive.sqlite3"
    raw = ivim_frame(_conditional_ivim()) + bytes(8)
    with monkeypatch.context() as old:
        old.setattr(module, "_MIGRATIONS", module._MIGRATIONS[:9])
        db = module.Archive(path)
        packet = _archive_row(db, raw, 10)
        old_result = decode(raw, include_tree=False)
        old_result["version"] = "1.0.6"
        old_result["references"][0]["item"]["conditions"] = False
        db.save_decode(packet, old_result)
        db.close()
    db = module.Archive(path)
    row, = db.pending()
    assert (row["id"], row["payload"], row["received_us"]) == (packet, raw, 10)
    db.save_decode(packet, decode(row["payload"], include_tree=False))
    assert db.pending() == []
    assert db.query({"message_type": "IVIM"})["items"][0]["ivim"]["item"]["conditions"] is True
    db.close()


@pytest.mark.parametrize("old_schema", [5, 8])
def test_ivim_refresh_preserves_archive_and_resumes(tmp_path, monkeypatch, old_schema):
    from custom_components.its_g5 import archive as module
    from custom_components.its_g5.decoder import DECODER_VERSION
    from custom_components.its_g5.exports import encode_pcap

    path = tmp_path / "archive.sqlite3"
    raw = ivim_frame() + bytes(8)
    unknown = frame(65535, raw[78:-8])
    stale = {"state": "unsupported", "error": "unsupported_btp_port", "version": "1.0.5"}
    with monkeypatch.context() as old:
        old.setattr(module, "_MIGRATIONS", module._MIGRATIONS[:old_schema])
        db = module.Archive(path)
        captured = _archive_row(db, raw, 10, "rear")
        unrelated = _archive_row(db, unknown, 20)
        untouched = _archive_row(db, b"invalid", 30)
        for packet in (captured, unrelated):
            db.save_decode(packet, stale)
        db.save_decode(untouched, {**stale, "error": "unsupported_transport"})
        live = _archive_row(db, ivim_frame(status=2), 40)
        db.close()

    db = module.Archive(path)
    fresh, = db.pending()
    assert fresh["id"] == live
    db.save_decode(live, decode(fresh["payload"], include_tree=False))
    first, = db.pending(1)
    assert first["id"] == captured
    db.save_decode(captured, decode(first["payload"], include_tree=False))
    db.close()

    db = module.Archive(path)
    remaining, = db.pending(1)
    assert remaining["id"] == unrelated
    db.save_decode(unrelated, decode(remaining["payload"], include_tree=False))
    assert db.pending() == []
    result = db.detail(captured)
    assert (result["id"], result["receiver"], result["topic"], result["received_us"], result["payload"]) == (
        captured, "rear", "its/rear/packet", 10, raw,
    )
    assert encode_pcap([result]).endswith(raw[:-8])
    assert db.detail(unrelated)["version"] == DECODER_VERSION
    assert db.detail(unrelated)["message_type"] is None
    assert db.detail(untouched)["version"] == "1.0.5"
    db.close()


def test_ivim_latest_ranks_by_report_identity_before_location_and_bounds(tmp_path):
    from copy import deepcopy
    from custom_components.its_g5.archive import Archive
    from tools.fixtures import STATION, ivim_value

    db = Archive(tmp_path / "archive.sqlite3")

    def report(receive, *, receiver="front", locations=True, **options):
        value = ivim_value(**options)
        if not locations:
            value["ivi"].pop("optional", None)
        raw = ivim_frame(value)
        packet = _archive_row(db, raw, receive, receiver)
        db.save_decode(packet, decode(raw, include_tree=False))
        return packet

    first = report(10, timestamp=200)
    stale = report(20, timestamp=100)
    other_provider = report(30, provider=12, timestamp=200)
    other_receiver = report(35, receiver="rear", timestamp=100)
    filters = {"message_type": "IVIM"}
    points = db.map_points(filters)["items"]
    assert {row["packet_id"] for row in points} == {first, other_provider, other_receiver}
    assert all(row["ivim"]["item"]["maximum"] == 80 for row in points)

    end = report(40, status=2, timestamp=200, station=33)
    same_time = report(45, timestamp=200)
    assert {row["packet_id"] for row in db.map_points(filters)["items"]} == {other_provider, other_receiver}
    assert {row["packet_id"] for row in db.map_points(filters, mode="observations")["items"]} == {
        first, stale, other_provider, other_receiver, same_time,
    }
    assert db.query(filters, 2)["items"][1]["ivim"]["status"] == "cancellation"
    assert db.query({"ids": [end]})["items"][0]["id"] == end
    front = {**filters, "receiver": "front", "station_id": STATION, "state": "complete", "end_us": 35}
    assert db.groups(front)["items"][0]["count"] == 3
    assert db.stations(front)["items"][0]["message_types"] == ["IVIM"]
    assert db.map_points(front, limit=1)["truncated"]
    report(47, status=1, provider=12, locations=False)
    assert [row["packet_id"] for row in db.map_points(filters)["items"]] == [other_receiver]

    value = ivim_value(status=1, timestamp=300)
    optional = value["ivi"]["optional"]
    second = deepcopy(optional[0])
    second[1]["referencePosition"].update(latitude=500_000_000, longitude=180_000_000)
    optional.append(second)
    raw = ivim_frame(value)
    winner = _archive_row(db, raw, 50)
    db.save_decode(winner, decode(raw, include_tree=False))
    points = db.map_points(filters)["items"]
    assert [point["index"] for point in points if point["packet_id"] == winner] == [0, 2]
    assert db.map_points(filters, extent_only=True)["total"] == 3
    assert db.map_points(filters, bounds=(17, 49, 19, 51))["total"] == 1
    front_only = {**filters, "receiver": "front"}
    value["ivi"]["mandatory"]["timeStamp"] = 400
    value["ivi"]["optional"] = [second]
    moved = ivim_frame(value)
    packet = _archive_row(db, moved, 51)
    db.save_decode(packet, decode(moved, include_tree=False))
    in_old_view = db.map_points(front_only, bounds=(14, 50, 15, 51))
    assert in_old_view["items"] == [] and in_old_view["has_locations"]
    terminated = ivim_frame(status=3, timestamp=500)
    packet = _archive_row(db, terminated, 52)
    db.save_decode(packet, decode(terminated, include_tree=False))
    latest = db.map_points(front_only)
    assert latest["items"] == [] and latest["has_positions"] and not latest["has_locations"]
    db.close()


@pytest.mark.parametrize("termination", [2, 3])
def test_ivim_latest_respects_termination_with_an_earlier_untimed_report(tmp_path, termination):
    from custom_components.its_g5.archive import Archive

    db = Archive(tmp_path / "archive.sqlite3")

    def report(received, timestamp, status=0):
        raw = ivim_frame(timestamp=timestamp, status=status)
        packet = _archive_row(db, raw, received)
        db.save_decode(packet, decode(raw, include_tree=False))
        return packet

    first = report(10, None)
    assert [point["packet_id"] for point in db.map_points({})["items"]] == [first]
    report(20, 200, termination)
    report(30, 200)
    report(40, 100)
    assert db.map_points({})["items"] == []
    assert db.map_points({}, mode="observations")["total"] == 3
    updated = report(50, 300, 1)
    assert [point["packet_id"] for point in db.map_points({})["items"]] == [updated]
    untimed_update = report(60, None, 1)
    assert [point["packet_id"] for point in db.map_points({})["items"]] == [untimed_update]
    db.close()
