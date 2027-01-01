"""Authorized packet notifications and automatic rule throttling."""
from __future__ import annotations

import json
import re
from collections import OrderedDict
from datetime import UTC, datetime
from html import escape
from time import monotonic

from homeassistant.core import Context, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from .const import PANEL_PATH

LOCAL_DESTINATION = "persistent_notification"
_OBSERVATION = {
    "CAM": "Cooperative awareness",
    "DENM": "Road event",
    "MAPEM": "Intersection geometry",
    "SPATEM": "Signal timing",
    "IVIM": "Reported road information",
    "SREM": "Signal request",
    "SSEM": "Signal request response",
}


@callback
def destinations(hass, settings):
    """List existing HA targets, including only explicitly enabled app actions."""
    result = {LOCAL_DESTINATION: "Home Assistant persistent notification"}
    if hass.services.has_service("notify", "send_message"):
        for entry in er.async_get(hass).entities.values():
            if entry.domain == "notify" and not entry.disabled and hass.states.get(entry.entity_id):
                result[entry.entity_id] = entry.name or entry.original_name or entry.entity_id
    for target in settings["notify_companion_actions"]:
        if hass.services.has_service("notify", target.split(".", 1)[1]):
            result[target] = target
    return [{"id": target, "name": label} for target, label in sorted(result.items())]


def preview(row, result):
    """Build the same limited text used by manual and automatic send."""
    timestamp = datetime.fromtimestamp(row["received_us"] / 1_000_000, UTC)
    message_type = result.get("message_type") or "Unknown packet"
    values = [
        str(message_type)[:32], timestamp.isoformat(timespec="seconds"),
        f"Receiver {re.sub(r'[^\w .:@/-]', '?', row['receiver'][:128])}",
    ]
    if result.get("station_id") is not None:
        values.append(f"Station {result['station_id']}")
    if result.get("security") == "signed_unverified":
        values.append("Signed · unverified")
    if observation := _OBSERVATION.get(message_type):
        values.append(observation)
    values.append(str(result.get("state") or "pending").capitalize())
    return escape(" · ".join(values)[:450], quote=False)


async def send(hass, settings, target, row, result, context: Context | None = None):
    """Invoke an available notification destination exactly once."""
    if target not in {item["id"] for item in destinations(hass, settings)}:
        raise HomeAssistantError("The notification destination is unavailable.")
    message = preview(row, result)
    link = f"/{PANEL_PATH}/packet/{row['id']}"
    if target == LOCAL_DESTINATION:
        await hass.services.async_call(
            "persistent_notification", "create",
            {"title": "ITS-G5 Explorer", "message": f"{message}\n\n[Open packet]({link})"},
            blocking=True, context=context,
        )
    elif target in settings["notify_companion_actions"]:
        await hass.services.async_call(
            "notify", target.split(".", 1)[1],
            {"title": "ITS-G5 Explorer", "message": message, "data": {"url": link, "clickAction": link}},
            blocking=True, context=context,
        )
    else:
        await hass.services.async_call(
            "notify", "send_message", {"message": message},
            target={"entity_id": target}, blocking=True, context=context,
        )


def rule_matches(rule, row, result):
    message_type = result.get("message_type") or "unknown"
    return (
        rule["enabled"]
        and (not rule["message_types"] or message_type in rule["message_types"])
        and (not rule["receiver"] or rule["receiver"] == row["receiver"])
        and (rule["station_id"] is None or rule["station_id"] == result.get("station_id"))
    )


class RuleGate:
    """Track bounded cooldowns for active rules, destinations and DENM actions."""

    def __init__(self):
        self._rules = {}
        self._destinations = {}
        self._actions = OrderedDict()

    def select(self, rules, row, result, now=None):
        """Return allowed destinations and the number of suppressed matches."""
        if now is None:
            now = monotonic()
        allowed = []
        suppressed = 0
        message_type = result.get("message_type") or "unknown"
        action = None
        if message_type == "DENM":
            for ref in result.get("references") or []:
                if ref.get("kind") in {"denm_action", "action_id"}:
                    action = json.dumps(ref, sort_keys=True)
                    break
        self._rules = {key: expiry for key, expiry in self._rules.items() if expiry > now}
        self._destinations = {key: expiry for key, expiry in self._destinations.items() if expiry > now}
        for index, rule in enumerate(rules):
            if not rule_matches(rule, row, result):
                continue
            target = rule["destination"]
            action_key = (target, action) if action else None
            if (index in self._rules or target in self._destinations
                    or (action_key and self._actions.get(action_key, 0) > now)):
                suppressed += 1
                continue
            until = now + rule["cooldown_seconds"]
            self._rules[index] = self._destinations[target] = until
            if action_key:
                self._actions[action_key] = until
                self._actions.move_to_end(action_key)
                if len(self._actions) > 2048:
                    self._actions.popitem(last=False)
            allowed.append(target)
        return allowed, suppressed
