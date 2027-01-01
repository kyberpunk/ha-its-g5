"""Classify retained observations for the optional Home Assistant map."""

from __future__ import annotations

import math
from collections import Counter, OrderedDict
from dataclasses import dataclass, replace
from datetime import UTC, datetime

SECOND_US = 1_000_000
DAY_US = 86_400 * SECOND_US
ITS_EPOCH_MS = 1_072_915_200_000
MAX_DENM_DURATION = 86_400
MAX_FUTURE_US = 60 * SECOND_US
_LEAP_BOUNDARIES = tuple(int(datetime(*date, tzinfo=UTC).timestamp()) * 1000 - ITS_EPOCH_MS + elapsed * 1000
                         for elapsed, date in enumerate(((2006, 1, 1), (2009, 1, 1), (2012, 7, 1),
                                                         (2015, 7, 1), (2017, 1, 1)), 1))
_KIND_SETTINGS = {
    "hazard": "native_map_hazards",
    "rsu": "native_map_rsus",
    "intersection": "native_map_intersections",
    "mobile": "native_map_mobile",
}
_KIND_ORDER = {"hazard": 0, "rsu": 1, "intersection": 1, "mobile": 2}
MOBILE_STATION_TYPES = frozenset(range(1, 12))
_MAX_CANDIDATES = {"hazard": 4096, "rsu": 1024, "intersection": 1024, "mobile": 1024}
_INFRA_CONFLICT_METERS = 150


def _integer(value, maximum):
    return type(value) is int and 0 <= value <= maximum


def _coordinates(location):
    if not location:
        return None
    lat, lon = location.get("latitude"), location.get("longitude")
    if type(lat) in (float, int) and type(lon) in (float, int) and -90 <= lat <= 90 and -180 <= lon <= 180:
        return lat, lon
    return None


def its_time_us(milliseconds):
    """Convert the supported TimestampIts field, accounting for elapsed leap seconds."""
    if not _integer(milliseconds, 2**42 - 1):
        return None
    leap_seconds = sum(milliseconds >= boundary for boundary in _LEAP_BOUNDARIES)
    return (ITS_EPOCH_MS + milliseconds - leap_seconds * 1000) * 1000


@dataclass(frozen=True, slots=True)
class Marker:
    kind: str
    key: str
    received_us: int
    packet_id: int
    expires_us: int
    position: tuple[float, float] | None
    public_id: str | None = None
    cause: int | None = None
    reference_ms: int = -1
    terminated: bool = False
    ambiguous_until_us: int = 0

    @property
    def order(self):
        # A termination at the same protocol time wins even if a duplicate arrives later.
        return self.reference_ms, self.terminated, self.received_us, self.packet_id


def allow_topic(settings, row):
    """Keep conventional lab traffic and disabled receiver IDs private."""
    return not row["topic"].startswith("lab/") and (
        not settings["receivers"] or row["receiver"] in settings["receivers"]
    )


def denm_times(row, reference):
    """Return a consistent detection/update interval in Unix microseconds."""
    detection = its_time_us(reference.get("detection_time"))
    event_time = its_time_us(reference.get("reference_time"))
    if detection is None or event_time is None or not detection <= event_time <= row["received_us"] + MAX_FUTURE_US:
        return None, None
    return detection, event_time


def denm_valid_until(reference):
    duration = reference.get("validity_duration")
    if reference.get("termination") is None and _integer(duration, MAX_DENM_DURATION):
        return its_time_us(reference["detection_time"] + duration * 1000)
    return None


def event_marker(row, reference, location):
    """Read the action state before deciding whether it has a publishable location."""
    origin, sequence = reference.get("originating_station_id"), reference.get("sequence_number")
    if not _integer(origin, 0xFFFFFFFF) or not _integer(sequence, 0xFFFF):
        return None
    detection, event_time = denm_times(row, reference)
    if detection is None:
        return None
    received_us = row["received_us"]
    terminated = reference.get("termination") in ("isCancellation", "isNegation")
    # Keep a state without a publishable validity/position long enough to supersede
    # a preceding alert. Active markers always use their protocol expiry.
    protocol_expiry = denm_valid_until(reference) or 0
    position = _coordinates(location) if protocol_expiry > received_us else None
    expires_us = protocol_expiry if position is not None else event_time + DAY_US
    return Marker("hazard", f"{origin}:{sequence}", received_us, row["id"], expires_us, position,
                  cause=reference.get("cause_code"), reference_ms=reference["reference_time"], terminated=terminated)


def _project(row, result, settings):
    if result.get("state") not in ("complete", "partial") or not allow_topic(settings, row):
        return
    message = result.get("message_type")
    station = result.get("station_id")
    locations = result.get("locations", ())
    received_us = row["received_us"]
    retention = (settings["retention_days"] or 36500) * DAY_US
    infrastructure_us = min(settings["native_map_infrastructure_days"] * DAY_US, retention)
    if message == "CAM" and _integer(station, 0xFFFFFFFF):
        station_type = result.get("station_type")
        kind = "rsu" if station_type == 15 else "mobile" if station_type in MOBILE_STATION_TYPES else None
        location = next((item for item in locations if item["role"] == "station"), None)
        if kind and settings[_KIND_SETTINGS[kind]] and (position := _coordinates(location)) is not None:
            life = infrastructure_us if kind == "rsu" else settings["native_map_mobile_minutes"] * 60 * SECOND_US
            yield Marker(kind, str(station), received_us, row["id"], received_us + life, position,
                         public_id=str(station) if kind == "rsu" else None)
    if message == "MAPEM" and settings["native_map_intersections"]:
        for location in locations:
            region, intersection = location.get("region"), location.get("intersection_id")
            if location["role"] != "intersection" or not _integer(intersection, 0xFFFF):
                continue
            if _integer(region, 0xFFFF):
                key = f"{region}:{intersection}"
                public_id = key
            elif region is None and _integer(station, 0xFFFFFFFF):
                key = f"{station}::{intersection}"
                public_id = str(intersection)
            else:
                continue
            if (position := _coordinates(location)) is not None:
                yield Marker("intersection", key, received_us, row["id"], received_us + infrastructure_us,
                             position, public_id=public_id)
    if message == "DENM" and settings["native_map_hazards"]:
        reference = next((item for item in result.get("references", ()) if item["kind"] == "denm_action"), None)
        if reference:
            location = next((item for item in locations if item["role"] == "event"), None)
            marker = event_marker(row, reference, location)
            if marker:
                if marker.position is not None:
                    marker = replace(marker, expires_us=min(marker.expires_us, received_us + retention))
                yield marker


def distance_squared(left, right):
    """Approximate local separation, including a longitude wrap at the antimeridian."""
    lat_a, lon_a = left
    lat_b, lon_b = right
    dx = ((lon_a - lon_b + 180) % 360 - 180) * math.cos(math.radians((lat_a + lat_b) / 2))
    return (111_195 * dx) ** 2 + (111_195 * (lat_a - lat_b)) ** 2


class Locations:
    """Track bounded current candidates, including hidden conflicting and ended reports."""

    def __init__(self, settings, suppressions=()):
        self.settings = settings
        self.suppressions = dict(suppressions)
        self.items = {kind: OrderedDict() for kind in _KIND_SETTINGS}
        self.limited = False

    def observe(self, row, result, now_us):
        immediate = False
        for marker in _project(row, result, self.settings):
            if marker.kind == "hazard":
                suppression = self.suppressions.get(marker.key)
                if suppression and _suppressed(marker, suppression, now_us):
                    continue
            candidates = self.items[marker.kind]
            previous = candidates.get(marker.key)
            if marker.expires_us <= now_us and (
                marker.kind != "hazard" or its_time_us(marker.reference_ms) + DAY_US <= now_us
            ):
                continue
            if previous is not None:
                if marker.kind != "hazard":
                    marker = _check_conflict(marker, previous)
                elif marker.order < previous.order:
                    continue
            if marker == previous:
                continue
            candidates[marker.key] = marker
            candidates.move_to_end(marker.key)
            if len(candidates) > _MAX_CANDIDATES[marker.kind]:
                candidates.popitem(last=False)
                self.limited = True
            if marker.kind == "hazard" and (previous is not None or marker.terminated):
                immediate |= marker.position is None or marker.expires_us <= now_us
        return immediate

    def selected(self, now_us):
        eligible = []
        self.suppressions = {key: value for key, value in self.suppressions.items() if value[1] > now_us}
        for candidates in self.items.values():
            for key, marker in tuple(candidates.items()):
                if marker.expires_us <= now_us:
                    if marker.kind != "hazard" or its_time_us(marker.reference_ms) + DAY_US <= now_us:
                        del candidates[key]
                elif marker.position is not None and marker.ambiguous_until_us <= now_us:
                    eligible.append(marker)
        eligible.sort(key=lambda marker: (_KIND_ORDER[marker.kind], -marker.received_us, marker.kind, marker.key))
        selected = eligible[:self.settings["native_map_limit"]]
        counts = dict.fromkeys(_KIND_SETTINGS, 0)
        counts.update(Counter(marker.kind for marker in selected))
        omitted = len(eligible) - len(selected) + sum(
            marker.ambiguous_until_us > now_us for candidates in self.items.values() for marker in candidates.values()
        )
        return {(marker.kind, marker.key): marker for marker in selected}, {
            "counts": counts, "omitted": omitted, "candidate_limit_reached": self.limited,
        }


def _check_conflict(marker, previous):
    older, newer = (marker, previous) if marker.order < previous.order else (previous, marker)
    until = max(newer.ambiguous_until_us, older.ambiguous_until_us)
    if newer.received_us < older.expires_us:
        mobile = newer.kind == "mobile"
        close_in_time = newer.received_us - older.received_us < 5 * SECOND_US
        threshold = 500 if mobile else _INFRA_CONFLICT_METERS
        if (not mobile or close_in_time) and distance_squared(older.position, newer.position) > threshold**2:
            until = max(until, older.expires_us)
    return replace(newer, ambiguous_until_us=until)


def _suppressed(marker, cutoff, now_us):
    reference_ms, until_us, last_deleted_id, retained_ceiling, blocked = cutoff
    if now_us >= until_us or marker.reference_ms > reference_ms:
        return False
    return marker.reference_ms < reference_ms or blocked or not last_deleted_id < marker.packet_id <= retained_ceiling
