"""Configuration flow for the Hermanos BBQ Pi server."""

import re
from typing import Any

import voluptuous as vol
from homeassistant import config_entries

from .const import (
    CONF_API_TOKEN,
    CONF_CERTIFICATE_FINGERPRINT,
    CONF_SERVER_HOST,
    CONF_SERVER_PORT,
    DOMAIN,
)

HOST = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.-]*$")
FINGERPRINT = re.compile(r"^[0-9a-fA-F]{64}$")


class HermanosBBQConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Set up a secure connection to the Pi grill server."""

    VERSION = 2

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            host = user_input[CONF_SERVER_HOST].strip().lower()
            port = user_input[CONF_SERVER_PORT]
            token = user_input[CONF_API_TOKEN].strip()
            fingerprint = user_input[CONF_CERTIFICATE_FINGERPRINT]
            fingerprint = fingerprint.replace(":", "").strip().lower()

            if not HOST.fullmatch(host):
                errors[CONF_SERVER_HOST] = "invalid_host"
            if not token:
                errors[CONF_API_TOKEN] = "invalid_token"
            if not FINGERPRINT.fullmatch(fingerprint):
                errors[CONF_CERTIFICATE_FINGERPRINT] = "invalid_fingerprint"

            if not errors:
                await self.async_set_unique_id(f"{host.lower()}:{port}")
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title=f"Hermanos BBQ ({host})",
                    data={
                        CONF_SERVER_HOST: host,
                        CONF_SERVER_PORT: port,
                        CONF_API_TOKEN: token,
                        CONF_CERTIFICATE_FINGERPRINT: fingerprint,
                    },
                )

        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_SERVER_HOST): str,
                    vol.Required(CONF_SERVER_PORT, default=8080): vol.All(
                        vol.Coerce(int), vol.Range(min=1, max=65535)
                    ),
                    vol.Required(CONF_API_TOKEN): str,
                    vol.Required(CONF_CERTIFICATE_FINGERPRINT): str,
                }
            ),
            errors=errors,
        )
