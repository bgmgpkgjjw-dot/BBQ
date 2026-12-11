"""Home Assistant integration for Hermanos BBQ thermometers."""

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_ADDRESS, Platform
from homeassistant.core import HomeAssistant

from .const import (
    CONF_API_TOKEN,
    CONF_CERTIFICATE_FINGERPRINT,
    CONF_SERVER_HOST,
    CONF_SERVER_PORT,
    DOMAIN,
)
from .coordinator import PiGrillServer, Thermometer

PLATFORMS = [Platform.SENSOR]


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    if CONF_ADDRESS in entry.data:
        source = Thermometer(
            hass, entry.data[CONF_ADDRESS], f"{DOMAIN}_{entry.entry_id}"
        )
    else:
        source = PiGrillServer(
            hass,
            entry.data[CONF_SERVER_HOST],
            entry.data[CONF_SERVER_PORT],
            entry.data[CONF_API_TOKEN],
            entry.data[CONF_CERTIFICATE_FINGERPRINT],
            f"{DOMAIN}_{entry.entry_id}",
        )
    entry.runtime_data = source
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    source.start(entry)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_unload_platforms_or_raise(entry, PLATFORMS)
    await entry.runtime_data.stop()


async def async_migrate_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    if entry.version == 1:
        hass.config_entries.async_update_entry(entry, version=2)
        return True
    return entry.version == 2
