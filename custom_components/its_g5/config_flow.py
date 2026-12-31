"""Integration setup and receiver configuration."""
from __future__ import annotations

import probatio
from homeassistant import config_entries
from homeassistant.components import mqtt
from homeassistant.core import callback
from homeassistant.helpers.selector import SelectSelector, SelectSelectorConfig, SelectSelectorMode

from .const import DEFAULTS, DOMAIN, EXPLORER_ACCESS_ADMIN, EXPLORER_ACCESS_ALL, NAME
from .settings import normalize_settings


def _schema(settings):
    return probatio.Schema({
        probatio.Required("packet_topic", default=settings["packet_topic"]): str,
        probatio.Optional("status_topic", default=settings["status_topic"]): str,
        probatio.Optional("receivers", default=", ".join(settings["receivers"])): str,
        probatio.Required("retention_days", default=settings["retention_days"] or 0): probatio.All(
            probatio.Coerce(int), probatio.Range(min=0, max=36500)
        ),
        probatio.Required("reserve_mb", default=settings["reserve_mb"]): probatio.All(
            probatio.Coerce(int), probatio.Range(min=1, max=1048576)
        ),
        probatio.Optional("explorer_access", default=settings["explorer_access"]): SelectSelector(
            SelectSelectorConfig(
                options=[EXPLORER_ACCESS_ADMIN, EXPLORER_ACCESS_ALL],
                mode=SelectSelectorMode.DROPDOWN,
                translation_key="explorer_access",
            )
        ),
    })


def _changes(data):
    return {
        **data,
        "status_topic": data.get("status_topic", ""),
        "receivers": [item.strip() for item in data.get("receivers", "").split(",") if item.strip()],
        "retention_days": data["retention_days"] or None,
    }


class ExplorerConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Set up the single integration entry."""
    VERSION = 1

    async def async_step_user(self, user_input=None):
        if self._async_current_entries():
            return self.async_abort(reason="single_instance_allowed")
        errors = {}
        if user_input is not None:
            try:
                settings = normalize_settings({}, _changes(user_input))
            except ValueError as err:
                errors["base"] = str(err)
            else:
                if not await mqtt.async_wait_for_mqtt_client(self.hass) or not mqtt.is_connected(self.hass):
                    errors["base"] = "mqtt_unavailable"
                else:
                    await self.async_set_unique_id(DOMAIN)
                    self._abort_if_unique_id_configured()
                    return self.async_create_entry(title=NAME, data=settings)
        return self.async_show_form(
            step_id="user", data_schema=self.add_suggested_values_to_schema(_schema(DEFAULTS), user_input),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry):
        return ExplorerOptionsFlow()


class ExplorerOptionsFlow(config_entries.OptionsFlowWithReload):
    """Change topics and shared recording options."""

    async def async_step_init(self, user_input=None):
        settings = {**DEFAULTS, **self.config_entry.data, **self.config_entry.options}
        errors = {}
        if user_input is not None:
            try:
                settings = normalize_settings(settings, _changes(user_input))
            except ValueError as err:
                errors["base"] = str(err)
            else:
                return self.async_create_entry(data=settings)
        return self.async_show_form(
            step_id="init", data_schema=self.add_suggested_values_to_schema(_schema(settings), user_input),
            errors=errors,
        )
