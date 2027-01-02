"""Project SPATEM times as integer milliseconds relative to signal generation."""

from collections import Counter

_END_HORIZON_MS = 300_000
_MINUTE_MS = 60_000
_HOUR_MS = 60 * _MINUTE_MS
_STOP = {"stop-And-Remain", "stop-Then-Proceed"}
_GREEN = {"protected-Movement-Allowed", "permissive-Movement-Allowed"}
_ACTIVE = _STOP | _GREEN | {"pre-Movement", "permissive-clearance", "protected-clearance", "caution-Conflicting-Traffic"}
_BLOCKED_STATUS = {
    1: "stopped_clock", 2: "failure_flash", 7: "standby", 8: "controller_failure",
    9: "controller_off", 13: "invalid_spat",
}
_TIMING_FIELDS = ("startTime", "minEndTime", "maxEndTime", "likelyTime", "confidence", "nextTime")


def _clock_reason(moy, milliseconds):
    if moy is None or milliseconds is None:
        return "missing_clock"
    if 60_000 <= milliseconds < 61_000:
        return "leap_second"
    if not (0 <= moy < 527_040 and 0 <= milliseconds < 60_000):
        return "invalid_clock"
    return None


def _status_reason(status):
    if status:
        bits, length = status
        return next((reason for bit, reason in _BLOCKED_STATUS.items()
                     if bit < length and bits & (1 << (length - bit - 1))), None)
    return None


def _mark(mark, minute_ms, generated_ms):
    if mark is None:
        return None, "missing_mark"
    if mark == 36_000:
        return None, "indefinite"
    if mark == 36_001:
        return None, "unknown_mark"
    if not 0 <= mark < 36_000:
        return None, "invalid_mark"
    milliseconds = mark * 100
    if milliseconds < minute_ms:
        milliseconds += _HOUR_MS
    relative = milliseconds - generated_ms
    if relative < 0:
        return None, "elapsed_mark"
    if relative > _END_HORIZON_MS:
        return None, "outside_horizon"
    return relative, None


def _bounds(timing, minute_ms, generated_ms):
    earliest, reason = _mark(timing.get("minEndTime"), minute_ms, generated_ms)
    if reason:
        return {"reason": reason}
    latest, latest_reason = _mark(timing.get("maxEndTime"), minute_ms, generated_ms)
    if latest is not None and latest < earliest:
        return {"reason": "inverted_bounds"}
    if latest_reason in {"elapsed_mark", "outside_horizon", "invalid_mark"}:
        return {"reason": latest_reason}
    result = {"earliest_ms": earliest}
    if latest is not None:
        result["latest_ms"] = latest
    likely, reason = _mark(timing.get("likelyTime"), minute_ms, generated_ms)
    if timing.get("confidence") == 0:
        reason = "no_confidence"
    elif likely is not None and (likely < earliest or (latest is not None and likely > latest)):
        reason = "likely_outside_bounds"
    if reason is None:
        result["likely_ms"] = likely
    elif "likelyTime" in timing:
        result["likely_reason"] = reason
    if latest_reason in {"indefinite", "unknown_mark"}:
        result["latest_reason"] = latest_reason
    return result


def _next_green(events, preceding, minute_ms, generated_ms):
    for event in events:
        phase = event.get("eventState")
        if phase not in _ACTIVE:
            return None
        timing = event.get("timing") or {}
        ending = _bounds(timing, minute_ms, generated_ms)
        lower, upper = preceding.get("earliest_ms"), preceding.get("latest_ms")
        start = {}
        if "startTime" in timing:
            instant, reason = _mark(timing["startTime"], minute_ms, generated_ms)
            if reason or (lower is not None and instant < lower) or (upper is not None and instant > upper):
                return None
            start = {"earliest_ms": instant, "latest_ms": instant}
        elif lower is not None and upper is not None:
            start = {key: preceding[key] for key in ("earliest_ms", "latest_ms", "likely_ms") if key in preceding}
        earliest_start = start.get("earliest_ms", lower)
        if earliest_start is not None and ending.get("earliest_ms", earliest_start) < earliest_start:
            return None
        if phase in _GREEN:
            return {"phase": phase, **start} if start else None
        preceding = ending
        if earliest_start is not None and "earliest_ms" not in preceding:
            preceding = {"earliest_ms": earliest_start}
    return None


def project_spatem(intersection, *, full=False, ambiguous=False):
    """Keep projected snapshots small and expose raw ordered events only on inspection."""
    moy, milliseconds = intersection.get("moy"), intersection.get("timeStamp")
    status = intersection.get("status")
    clock = {key: value for key, value in {
        "moy": moy, "ms_in_minute": milliseconds, "status": list(status) if status else None,
    }.items() if value is not None}
    clock_reason = _clock_reason(moy, milliseconds)
    controller_reason = _status_reason(status)
    packet_reason = "ambiguous_intersection" if ambiguous else controller_reason
    minute_ms = ((moy or 0) % 60) * _MINUTE_MS
    generated_ms = minute_ms + (milliseconds or 0)
    movements = intersection["states"]
    occurrences = Counter(movement["signalGroup"] for movement in movements)
    groups = []
    details = []
    for movement in movements:
        group = movement["signalGroup"]
        events = movement["state-time-speed"]
        first, *future = events
        phase = first["eventState"]
        timing = first.get("timing")
        reason = packet_reason
        if not reason and occurrences[group] > 1:
            reason = "duplicate_group"
        if not reason and phase not in _ACTIVE:
            reason = "phase_unavailable"
        if not reason:
            reason = "missing_timing" if timing is None else clock_reason
        bounds = {"reason": reason} if reason else _bounds(timing, minute_ms, generated_ms)
        state = {"group": group, "phase": phase, "timing": bounds}
        if future:
            state["next_phase"] = future[0]["eventState"]
        if phase in _STOP and not clock_reason and bounds.get("reason") in {
            None, "missing_timing", "indefinite", "unknown_mark",
        }:
            green = _next_green(future, bounds, minute_ms, generated_ms)
            if green:
                state["next_green"] = green
        groups.append(state)
        if full:
            details.append({"group": group, "events": [
                {"phase": event["eventState"], "marks": {key: event["timing"][key]
                 for key in _TIMING_FIELDS if key in event["timing"]}} if "timing" in event
                else {"phase": event["eventState"]}
                for event in events
            ]})
    return groups, clock, details
