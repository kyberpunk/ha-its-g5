"""Home Assistant entry points for ITS-G5 Explorer."""
from importlib import import_module

from .const import DOMAIN


def _validate_config(config):
    from homeassistant.helpers.config_validation import config_entry_only_config_schema

    return config_entry_only_config_schema(DOMAIN)(config)


CONFIG_SCHEMA = _validate_config


async def async_setup(hass, config):
    """Load the Home Assistant adapter without importing HA in offline tools."""
    module = await hass.async_add_executor_job(import_module, f"{__name__}.integration")
    return await module.async_setup(hass, config)


async def async_setup_entry(hass, entry):
    from .integration import async_setup_entry as setup_entry

    return await setup_entry(hass, entry)


async def async_unload_entry(hass, entry):
    from .integration import async_unload_entry as unload_entry

    return await unload_entry(hass, entry)
