"""ITS-G5 Explorer Home Assistant custom integration."""
from __future__ import annotations

import sqlite3
from hashlib import sha256
from pathlib import Path

from homeassistant.components import frontend, mqtt, panel_custom
from homeassistant.components.http import StaticPathConfig
from homeassistant.const import EVENT_HOMEASSISTANT_STOP, Platform
from homeassistant.exceptions import ConfigEntryNotReady, HomeAssistantError

from . import api
from .const import DOMAIN, EXPLORER_ACCESS_ALL, NAME, PANEL_PATH, STATIC_URL
from .runtime import Explorer
from .settings import explorer_access

_PLATFORMS = [Platform.SENSOR, Platform.GEO_LOCATION]


async def async_setup(hass, config):
    """Register routes once for the lifetime of the Home Assistant server."""
    assets = Path(__file__).parent / "www"
    bundle = await hass.async_add_executor_job((assets / "panel.js").read_bytes)
    revision = sha256(bundle).hexdigest()[:12]
    hass.data[DOMAIN] = {"live_listeners": set(), "panel_url": f"{STATIC_URL}/panel.js?v={revision}"}
    await hass.http.async_register_static_paths([StaticPathConfig(STATIC_URL, str(assets), False)])
    api.register(hass)
    return True


async def async_setup_entry(hass, entry):
    """Open the archive and subscribe via Home Assistant MQTT."""
    if not await mqtt.async_wait_for_mqtt_client(hass):
        raise ConfigEntryNotReady("Home Assistant MQTT is unavailable.")
    runtime = Explorer(hass, entry)
    try:
        await runtime.start()
        hass.data[DOMAIN]["runtime"] = runtime
        await hass.config_entries.async_forward_entry_setups(entry, _PLATFORMS)
        await panel_custom.async_register_panel(
            hass, PANEL_PATH, "its-g5-panel", NAME, "mdi:traffic-light",
            module_url=hass.data[DOMAIN]["panel_url"], require_admin=explorer_access(entry) != EXPLORER_ACCESS_ALL,
        )
    except (OSError, sqlite3.Error, HomeAssistantError) as err:
        await runtime.stop()
        hass.data[DOMAIN].pop("runtime", None)
        raise ConfigEntryNotReady("The ITS-G5 archive or MQTT subscription is unavailable.") from err
    except Exception:
        await runtime.stop()
        hass.data[DOMAIN].pop("runtime", None)
        raise

    async def on_stop(event):
        await runtime.stop()

    entry.async_on_unload(hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, on_stop))
    return True


async def async_unload_entry(hass, entry):
    """Remove subscriptions and close the database after unloading entities."""
    runtime = hass.data[DOMAIN]["runtime"]
    if runtime.native_map is not None:
        await runtime.native_map.stop()
    if not await hass.config_entries.async_unload_platforms(entry, _PLATFORMS):
        if runtime.native_map is not None:
            runtime.native_map.start()
        return False
    frontend.async_remove_panel(hass, PANEL_PATH)
    hass.data[DOMAIN].pop("runtime")
    await runtime.stop()
    return True
