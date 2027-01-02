from copy import deepcopy

import pytest

from custom_components.its_g5.decoder import decode
from custom_components.its_g5.spatem import project_spatem
from tools.fixtures import frame

TIMED_SPATEM = bytes.fromhex("0204000030160018800184e28400000086927100000114673e7b3e993e8a2a421f451f5400")


def intersection(timing, *, minute=2153, millisecond=10_000, future=(), phase="stop-And-Remain", status=0):
    first = {"eventState": phase}
    if timing is not None:
        first["timing"] = timing
    return {"moy": minute, "timeStamp": millisecond, "status": (status, 16),
            "states": [{"signalGroup": 1, "state-time-speed": [first, *future]}]}


def test_pinned_vector_preserves_timing_and_phase_on_fast_and_full_paths():
    payload = frame(2004, TIMED_SPATEM)
    full = decode(payload)
    fast = decode(payload, include_tree=False)
    assert full["state"] == "complete"
    assert fast["references"] == full["references"]
    assert "signal_details" not in fast
    report, = full["references"]
    assert report["signal_clock"] == {"moy": 2153, "ms_in_minute": 10000, "status": [0, 16]}
    group, = report["signal_states"]
    assert group == {"group": 1, "phase": "protected-Movement-Allowed", "next_phase": "protected-clearance",
                     "timing": {"earliest_ms": 9000, "latest_ms": 15000, "likely_ms": 12000}}
    detail, = full["signal_details"]["0"]
    assert detail["events"][0]["marks"]["confidence"] == 5
    assert detail["events"][1]["phase"] == "protected-clearance"


@pytest.mark.parametrize(("timing", "expected"), [
    (None, {"reason": "missing_timing"}),
    ({"minEndTime": 31990}, {"earliest_ms": 9000}),
    ({"minEndTime": 32020, "maxEndTime": 32020}, {"earliest_ms": 12000, "latest_ms": 12000}),
    ({"minEndTime": 31990, "maxEndTime": 36000}, {"earliest_ms": 9000, "latest_reason": "indefinite"}),
    ({"minEndTime": 36001}, {"reason": "unknown_mark"}),
    ({"minEndTime": 31990, "maxEndTime": 31980}, {"reason": "inverted_bounds"}),
    ({"minEndTime": 31990, "likelyTime": 32020, "confidence": 0}, {"earliest_ms": 9000, "likely_reason": "no_confidence"}),
    ({"minEndTime": 31990, "maxEndTime": 32020, "likelyTime": 32050},
     {"earliest_ms": 9000, "latest_ms": 12000, "likely_reason": "likely_outside_bounds"}),
    ({"minEndTime": 31890}, {"reason": "elapsed_mark"}),
    ({"minEndTime": 31801}, {"reason": "elapsed_mark"}),
    ({"minEndTime": 31799}, {"reason": "outside_horizon"}),
])
def test_phase_kept_with_conservative_bounds(timing, expected):
    groups, _, _ = project_spatem(intersection(timing))
    assert groups == [{"group": 1, "phase": "stop-And-Remain", "timing": expected}]


@pytest.mark.parametrize(("mark", "expected"), [(25, 4000), (0, 1500), (35985, 0)])
def test_end_marks_across_the_hour_and_zero(mark, expected):
    groups, _, _ = project_spatem(intersection({"minEndTime": mark}, minute=719, millisecond=58_500))
    assert groups[0]["timing"] == {"earliest_ms": expected}


@pytest.mark.parametrize(("minute", "millisecond", "status", "reason"), [
    (None, 0, 0, "missing_clock"), (527040, 0, 0, "invalid_clock"), (0, 65535, 0, "invalid_clock"),
    (0, 60000, 0, "leap_second"), (0, 61000, 0, "invalid_clock"), (0, 0, 1 << 14, "stopped_clock"),
    (0, 0, 1 << 13, "failure_flash"), (0, 0, 1 << 7, "controller_failure"),
    (0, 0, 1 << 6, "controller_off"), (0, 0, 1 << 2, "invalid_spat"),
])
def test_clock_and_controller_status(minute, millisecond, status, reason):
    groups, _, _ = project_spatem(intersection({"minEndTime": 0}, minute=minute, millisecond=millisecond, status=status))
    assert groups[0]["timing"] == {"reason": reason}


def test_next_green_requires_a_reported_transition_in_order():
    preparation = {"eventState": "pre-Movement", "timing": {"minEndTime": 31970, "maxEndTime": 31980}}
    green = {"eventState": "protected-Movement-Allowed", "timing": {"minEndTime": 32100}}
    value = intersection({"minEndTime": 31950, "maxEndTime": 31960, "startTime": 31800, "nextTime": 34000},
                         future=[preparation, green])
    groups, _, details = project_spatem(value, full=True)
    assert groups[0]["next_phase"] == "pre-Movement"
    assert groups[0]["next_green"] == {"phase": "protected-Movement-Allowed", "earliest_ms": 7000, "latest_ms": 8000}
    assert [event["phase"] for event in details[0]["events"]] == ["stop-And-Remain", "pre-Movement", "protected-Movement-Allowed"]
    assert details[0]["events"][0]["marks"]["nextTime"] == 34000
    green["timing"]["startTime"] = 31971
    assert project_spatem(value)[0][0]["next_green"]["earliest_ms"] == 7100
    green["timing"]["startTime"] = 31900
    assert "next_green" not in project_spatem(value)[0][0]
    value["states"][0]["state-time-speed"] = value["states"][0]["state-time-speed"][:1]
    assert "next_green" not in project_spatem(value)[0][0]


def test_duplicate_group_and_intersection_do_not_claim_a_prediction():
    value = intersection({"minEndTime": 31990})
    assert project_spatem(value, ambiguous=True)[0][0]["timing"] == {"reason": "ambiguous_intersection"}
    value["states"].append(deepcopy(value["states"][0]))
    assert [group["timing"]["reason"] for group in project_spatem(value)[0]] == ["duplicate_group"] * 2


def test_signed_prediction_keeps_the_security_and_trailer_diagnostics():
    from tools.fixtures import _signed_frame, common_payload

    captured = _signed_frame(common_payload(2004, TIMED_SPATEM), False)
    signed = decode(captured)
    assert (signed["state"], signed["security"]) == ("complete", "signed_unverified")
    with_trailer = decode(captured + bytes(range(8)), include_tree=False)
    assert (with_trailer["state"], with_trailer["error"]) == ("partial", "unrecognized_capture_trailer")
    assert signed["references"] == with_trailer["references"]
