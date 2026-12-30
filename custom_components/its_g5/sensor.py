"""Read-only standard sensors for each enabled receiver."""
from __future__ import annotations

from datetime import UTC, datetime

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorStateClass,
)
from homeassistant.core import callback
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo

from .const import DOMAIN

_DESCRIPTIONS = {
    "connection": {"device_class": SensorDeviceClass.ENUM, "options": ["online", "offline"]},
    "packet_count": {"state_class": SensorStateClass.TOTAL_INCREASING},
    "last_reception": {"device_class": SensorDeviceClass.TIMESTAMP},
}


async def async_setup_entry(hass, entry, async_add_entities):
    """Add receivers as they are configured or first observed."""
    runtime = hass.data[DOMAIN]["runtime"]
    entities = {}

    @callback
    def update(event):
        if event["kind"] != "status" or runtime.closing:
            return
        rows = {row["id"]: row for row in runtime.status()["receivers"] if row["enabled"]}
        new = []
        for receiver, row in rows.items():
            if receiver in entities:
                continue
            entities[receiver] = [
                ReceiverSensor(receiver, row["name"], field, description)
                for field, description in _DESCRIPTIONS.items()
            ]
            new.extend(entities[receiver])
        for receiver, sensors in entities.items():
            for sensor in sensors:
                sensor.refresh(rows.get(receiver))
        if new:
            async_add_entities(new)

    update({"kind": "status"})
    runtime.listeners.add(update)
    entry.async_on_unload(lambda: runtime.listeners.discard(update))


class ReceiverSensor(SensorEntity):
    """Expose last known receiver status, committed count and last reception."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, receiver, name, field, description):
        self._field = field
        self._attr_translation_key = field
        self._attr_unique_id = f"{receiver}_{field}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, receiver)},
            name=name,
            entry_type=DeviceEntryType.SERVICE,
        )
        self._attr_native_value = None
        for key, value in description.items():
            setattr(self, f"_attr_{key}", value)

    @callback
    def refresh(self, receiver):
        available = receiver is not None
        value = None
        if receiver:
            if self._field == "connection":
                value = receiver["status"]
            elif self._field == "packet_count":
                value = receiver["received_count"]
            elif receiver["last_received_us"] is not None:
                value = datetime.fromtimestamp(receiver["last_received_us"] / 1_000_000, UTC)
        changed = value != self._attr_native_value or available != self.available
        self._attr_native_value = value
        self._attr_available = available
        if changed and self.hass is not None:
            self.async_write_ha_state()
