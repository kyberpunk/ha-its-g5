"""Validate shared settings and receiver topics."""
from __future__ import annotations

import re
from urllib.parse import urlsplit

from .const import DEFAULTS, EXPLORER_ACCESS_ADMIN, EXPLORER_ACCESS_ALL

_COMMAND_SEGMENTS = {"command", "commands", "cmd", "set", "control", "write"}
_TILE_FIELDS = {"{z}", "{x}", "{y}"}
_ACTION = re.compile(r"notify\.mobile_app_[a-z0-9_]+\Z")
_NOTIFY_ENTITY = re.compile(r"notify\.[a-z0-9_]+\Z")


def topic_parts(pattern: str) -> list[str]:
    """Accept one receiver wildcard in an otherwise literal topic."""
    if not isinstance(pattern, str) or not 1 <= len(pattern.encode()) <= 256:
        raise ValueError("invalid_topic")
    parts = pattern.split("/")
    if (
        len(parts) < 2
        or parts.count("+") != 1
        or parts[-1] == "+"
        or parts[0].startswith("$")
        or any(not part or part != part.strip() or "#" in part or "\0" in part
               or ("+" in part and part != "+") or part.casefold() in _COMMAND_SEGMENTS
               for part in parts)
    ):
        raise ValueError("invalid_topic")
    return parts


def receiver_for(pattern: str, topic: str) -> str | None:
    """Extract the original receiver level, rejecting unexpected topics."""
    source = pattern.split("/")
    actual = topic.split("/")
    if len(source) != len(actual) or any(
        expected != "+" and expected != level for expected, level in zip(source, actual)
    ):
        return None
    receiver = actual[source.index("+")]
    return receiver if receiver and receiver.casefold() not in _COMMAND_SEGMENTS and len(receiver) <= 128 else None


def _integer(value, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError("invalid_settings")
    return value


def _string(value, size, allow_empty=False):
    if not isinstance(value, str) or len(value) > size or "\0" in value or (not value and not allow_empty):
        raise ValueError("invalid_settings")
    return value


def _strings(values, size, count):
    if not isinstance(values, list) or len(values) > count:
        raise ValueError("invalid_settings")
    return list(dict.fromkeys(_string(value, size) for value in values))


def explorer_access(entry):
    """Read the entry's current access policy, including during an options reload."""
    return entry.options.get("explorer_access", entry.data.get("explorer_access", EXPLORER_ACCESS_ADMIN))


def normalize_settings(current: dict, changes: dict) -> dict:
    """Merge a partial update without accepting unknown setting names."""
    if not isinstance(changes, dict) or set(changes) - DEFAULTS.keys():
        raise ValueError("invalid_settings")
    settings = {**DEFAULTS, **current, **changes}
    packet = topic_parts(settings["packet_topic"])
    if settings["status_topic"]:
        status = topic_parts(settings["status_topic"])
        if len(packet) == len(status) and all(
            first == second or "+" in (first, second) for first, second in zip(packet, status)
        ):
            raise ValueError("overlapping_topics")
    else:
        settings["status_topic"] = ""
    settings["receivers"] = _strings(settings["receivers"], 128, 200)
    names = settings["receiver_names"]
    if not isinstance(names, dict) or len(names) > 200:
        raise ValueError("invalid_settings")
    settings["receiver_names"] = {_string(key, 128): _string(value, 128) for key, value in names.items()}
    retention = settings["retention_days"]
    settings["retention_days"] = None if retention is None else _integer(retention, 1, 36500)
    settings["reserve_mb"] = _integer(settings["reserve_mb"], 1, 1048576)
    if settings["explorer_access"] not in (EXPLORER_ACCESS_ADMIN, EXPLORER_ACCESS_ALL):
        raise ValueError("invalid_settings")
    if type(settings["use_default_tiles"]) is not bool:
        raise ValueError("invalid_tiles")
    for key in ("enabled", "rsus", "intersections", "hazards", "mobile"):
        if type(settings[f"native_map_{key}"]) is not bool:
            raise ValueError("invalid_native_map")
    for key, maximum in (("infrastructure_days", 90), ("mobile_minutes", 60), ("limit", 500)):
        if type(settings[f"native_map_{key}"]) is not int or not 1 <= settings[f"native_map_{key}"] <= maximum:
            raise ValueError("invalid_native_map")
    tile = _string(settings["tile_url"], 500, True)
    attribution = _string(settings["tile_attribution"], 300, True)
    if tile:
        url = urlsplit(tile)
        if url.scheme != "https" or not url.hostname or url.username or url.password or not attribution:
            raise ValueError("invalid_tiles")
        if not all(field in tile for field in _TILE_FIELDS) or set(re.findall(r"\{[^}]*\}", tile)) != _TILE_FIELDS:
            raise ValueError("invalid_tiles")
    actions = _strings(settings["notify_companion_actions"], 100, 30)
    if any(not _ACTION.fullmatch(action) for action in actions):
        raise ValueError("invalid_destination")
    settings["notify_companion_actions"] = actions
    rules = settings["notify_rules"]
    if not isinstance(rules, list) or len(rules) > 30:
        raise ValueError("invalid_settings")
    settings["notify_rules"] = [_rule(rule) for rule in rules]
    return settings


def _rule(rule):
    if not isinstance(rule, dict) or set(rule) - {
        "enabled", "destination", "message_types", "receiver", "station_id", "cooldown_seconds"
    }:
        raise ValueError("invalid_settings")
    enabled = rule.get("enabled", False)
    if type(enabled) is not bool:
        raise ValueError("invalid_settings")
    destination = _string(rule.get("destination"), 100, allow_empty=not enabled)
    if destination and destination != "persistent_notification" and not _NOTIFY_ENTITY.fullmatch(destination):
        raise ValueError("invalid_destination")
    station = rule.get("station_id")
    return {
        "enabled": enabled,
        "destination": destination,
        "message_types": _strings(rule.get("message_types", []), 32, 32),
        "receiver": _string(rule.get("receiver") or "", 128, True),
        "station_id": None if station in (None, "") else _integer(station, 0, 4294967295),
        "cooldown_seconds": _integer(rule.get("cooldown_seconds", 60), 1, 86400),
    }
