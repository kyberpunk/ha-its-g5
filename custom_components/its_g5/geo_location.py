"""Publish selected current ITS-G5 reports as transient native map entities."""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from contextlib import suppress
from datetime import UTC, datetime
from hashlib import blake2s

from homeassistant.components.geo_location import GeolocationEvent
from homeassistant.helpers.entity_platform import async_get_current_platform

from .const import DOMAIN, QUEUE_PACKETS
from .native_locations import SECOND_US, Locations
from .runtime import now_us

_LOGGER = logging.getLogger(__name__)
_INTERVAL = 5
_ICONS = {
    "rsu": "mdi:radio-tower", "intersection": "mdi:directions-fork",
    "hazard": "mdi:alert", "mobile": "mdi:car",
}
_HAZARDS = {
    2: ("accident", "mdi:car-emergency"),
    3: ("roadworks", "mdi:excavator"),
    94: ("stationary_vehicle", "mdi:car-off"),
}


def _appearance(marker):
    hazard = _HAZARDS.get(marker.cause) if marker.kind == "hazard" else None
    return hazard or (marker.kind, _ICONS[marker.kind])


async def async_setup_entry(hass, entry, async_add_entities):
    """Connect the native map publisher to the existing archive runtime."""
    runtime = hass.data[DOMAIN]["runtime"]
    platform = async_get_current_platform()
    runtime.native_map = NativeMap(runtime, platform.async_add_entities)
    runtime.native_map.start()


def _minute(timestamp_us):
    return datetime.fromtimestamp(timestamp_us // (60 * SECOND_US) * 60, UTC).isoformat()


class TrafficLocation(GeolocationEvent):
    """A geolocation feed item without a permanent device or registry entry."""

    _attr_source = DOMAIN
    _attr_should_poll = False
    _attr_has_entity_name = True

    def __init__(self, marker, entry_id):
        token = blake2s(f"{entry_id}:{marker.key}".encode(), digest_size=8).hexdigest()
        self.entity_id = f"geo_location.{DOMAIN}_{marker.kind}_{token}"
        self._attr_translation_key, self._attr_icon = _appearance(marker)
        if marker.public_id is not None:
            self._attr_translation_placeholders = {"identifier": marker.public_id}

    def update_report(self, marker, config, *, write=False):
        latitude, longitude = marker.position
        attributes = {
            "location_type": marker.kind,
            "last_seen": _minute(marker.received_us),
            "expires_at": _minute(marker.expires_us),
            "verification": "unverified",
        }
        if marker.public_id is not None:
            attributes["infrastructure_id"] = marker.public_id
        default_origin = config.config_source == "default" and (config.latitude, config.longitude) == (0, 0)
        distance = None if default_origin else config.distance(latitude, longitude)
        distance = None if distance is None else round(distance, 1)
        unit = None if distance is None else config.units.length_unit
        values = (round(latitude, 5), round(longitude, 5), distance, unit, attributes, *_appearance(marker))
        if values == (
            self._attr_latitude, self._attr_longitude, self._attr_distance,
            self.unit_of_measurement, self.extra_state_attributes, self.translation_key, self.icon,
        ):
            return
        previous_key = self.translation_key
        (self._attr_latitude, self._attr_longitude, self._attr_distance,
         self._attr_unit_of_measurement, self._attr_extra_state_attributes,
         self._attr_translation_key, self._attr_icon) = values
        if previous_key != self.translation_key:
            # HA caches the translated name of an entity independently of its icon.
            self.__dict__.pop("_name_translation_key", None)
            self.__dict__.pop("name", None)
        if write:
            self.async_write_ha_state()


class NativeMap:
    """Coalesce updates independently of open dashboards and MQTT idle periods."""

    def __init__(self, runtime, add_entities):
        self.runtime = runtime
        self.add_entities = add_entities
        self._locations = Locations(runtime.settings)
        self._entities = {}
        self._task = None
        self._closed = False
        self._lock = asyncio.Lock()
        self._wake = asyncio.Event()
        self._scan = True
        self._buffer = None
        self.status = self._locations.selected(now_us())[1]

    def start(self):
        self._closed = False
        self._scan = True
        self._task = self.runtime.entry.async_create_background_task(
            self.runtime.hass, self._run(), "its-g5-native-map",
        )

    async def stop(self):
        if self._closed:
            return
        self._closed = True
        if self._task is not None:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task
        async with self._lock:
            for entity in self._entities.values():
                await entity.async_remove()
            self._entities.clear()

    def observe(self, row, result):
        if self._closed or not self.runtime.settings["native_map_enabled"]:
            return
        if self._buffer is not None:
            if len(self._buffer) == self._buffer.maxlen:
                self._scan = True
            self._buffer.append((row, result))
            return
        try:
            if self._locations.observe(row, result, now_us()):
                self._wake.set()
        except (ValueError, KeyError, TypeError):
            self._scan = True
            self._failed()
            self._wake.set()

    async def refresh(self):
        """Apply changes to settings or retained rows before returning to the UI."""
        self._scan = True
        await self._reconcile()

    async def _run(self):
        while not self._closed:
            self._wake.clear()
            await self._reconcile()
            with suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), _INTERVAL)

    async def _reconcile(self):
        async with self._lock:
            if self._closed:
                return
            try:
                await self._update()
            except Exception as error:
                self._failed(type(error).__name__)
            else:
                self.runtime._warn("native_map")

    def _failed(self, error_type="metadata error"):
        if "native_map" not in self.runtime.warnings:
            _LOGGER.warning("ITS-G5 could not update the Home Assistant Map (%s)", error_type)
        self.runtime._warn("native_map", "Home Assistant Map updates failed and will be retried.")

    async def _update(self):
        settings = self.runtime.settings
        enabled = settings["native_map_enabled"]
        if self._scan:
            self._scan = False
            if enabled:
                self._buffer = deque(maxlen=QUEUE_PACKETS)
                try:
                    self._locations = await self.runtime.db("native_locations", settings, now_us())
                    for row, result in self._buffer:
                        self._locations.observe(row, result, now_us())
                except Exception:
                    self._scan = True
                    raise
                finally:
                    self._buffer = None
                if self.runtime.settings is not settings and self._scan:
                    return
            else:
                self._locations = Locations(settings)
        desired, counts = self._locations.selected(now_us())
        if not enabled:
            desired = {}
        for key in self._entities.keys() - desired.keys():
            await self._entities[key].async_remove()
            del self._entities[key]
        add = {}
        for key, marker in desired.items():
            current = self._entities.get(key)
            entity = current or TrafficLocation(marker, self.runtime.entry.entry_id)
            entity.update_report(marker, self.runtime.hass.config, write=current is not None)
            if current is None:
                add[key] = entity
        if add:
            try:
                await self.add_entities(list(add.values()))
            finally:
                self._entities.update((key, entity) for key, entity in add.items() if entity.hass is not None)
            if add.keys() - self._entities.keys():
                raise RuntimeError("Could not register all ITS-G5 map locations.")
        if counts != self.status:
            self.status = counts
            self.runtime.emit("status")
