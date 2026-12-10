import logging

import voluptuous as vol
from homeassistant import config_entries
from homeassistant.config_entries import SOURCE_REAUTH, ConfigEntry
from homeassistant.core import callback
from homeassistant.helpers import aiohttp_client
from homeassistant.helpers.event import async_call_later

from .const import COORDINATOR, DOMAIN
from .eufy_security_api.api_client import ApiClient
from .eufy_security_api.exceptions import WebSocketConnectionException
from .model import Config, ConfigField

_LOGGER = logging.getLogger(__name__)


class EufySecurityOptionFlowHandler(config_entries.OptionsFlow):
    """Option flow handler for integration"""

    def __init__(self, config_entry: ConfigEntry) -> None:
        """Initialize option flow handler"""
        self.config = Config.parse(config_entry)
        self.schema = vol.Schema(
            {
                vol.Optional(
                    ConfigField.sync_interval.name, default=self.config.sync_interval
                ): vol.All(vol.Coerce(int), vol.Range(min=5, max=86400)),
                vol.Optional(
                    ConfigField.rtsp_server_address.name,
                    default=self.config.rtsp_server_address,
                ): str,
                vol.Optional(
                    ConfigField.dashboard_port.name, default=self.config.dashboard_port
                ): vol.All(vol.Coerce(int), vol.Range(min=1, max=65535)),
                vol.Optional(
                    ConfigField.show_sidebar_panel.name,
                    default=self.config.show_sidebar_panel,
                ): bool,
                vol.Optional(
                    ConfigField.no_stream_in_hass.name,
                    default=self.config.no_stream_in_hass,
                ): bool,
                vol.Optional("s380_person_from_record", default=self.config.s380_person_from_record): bool,
                vol.Optional(
                    "live_diagnostic_camera",
                    default="",
                    description={"suggested_value": self.config.live_diagnostic_camera},
                ): vol.Match(r"^(?:T817L[A-Z0-9]{8,20})?$"),
                vol.Optional(
                    ConfigField.stream_linger_seconds.name,
                    default=self.config.stream_linger_seconds,
                ): vol.All(vol.Coerce(int), vol.Range(min=0, max=30)),
                vol.Optional(
                    ConfigField.name_for_custom1.name,
                    default=self.config.name_for_custom1,
                ): str,
                vol.Optional(
                    ConfigField.name_for_custom2.name,
                    default=self.config.name_for_custom2,
                ): str,
                vol.Optional(
                    ConfigField.name_for_custom3.name,
                    default=self.config.name_for_custom3,
                ): str,
            }
        )

    async def async_step_init(self, user_input=None):
        """Form handler"""
        if user_input is not None:
            return self.async_create_entry(title="", data=user_input)

        return self.async_show_form(step_id="init", data_schema=self.schema)


class EufySecurityFlowHandler(config_entries.ConfigFlow, domain=DOMAIN):
    """Config flow handler for integration"""

    VERSION = 3

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry):
        return EufySecurityOptionFlowHandler(config_entry)

    def __init__(self) -> None:
        self._errors = {}

    async def async_step_user(self, user_input=None):
        self._errors = {}

        if self.source == SOURCE_REAUTH:
            coordinator = self.hass.data[DOMAIN][COORDINATOR]
            if coordinator.config.mfa_required is True:
                mfa_input = user_input[ConfigField.mfa_input.name]
                await coordinator.set_mfa_and_connect(mfa_input)
            else:
                captcha_id = coordinator.config.captcha_id
                captcha_input = user_input[ConfigField.captcha_input.name]
                coordinator.config.captcha_id = None
                coordinator.config.captcha_img = None
                await coordinator.set_captcha_and_connect(captcha_id, captcha_input)

            config_entry_id = None
            for entry in self._async_current_entries():
                config_entry_id = entry.entry_id

            async def try_reloading(_now):
                await coordinator.disconnect()
                self.hass.data[DOMAIN] = {}
                await self.hass.config_entries.async_reload(config_entry_id)

            async_call_later(self.hass, 3, try_reloading)
            return self.async_abort(reason="reauth_successful")

        if self._async_current_entries():
            return self.async_abort(reason="single_instance_allowed")

        if user_input is not None:
            valid = await self._test_credentials(
                user_input[ConfigField.host.name], user_input[ConfigField.port.name]
            )
            if valid:
                return self.async_create_entry(
                    title=user_input[ConfigField.host.name], data=user_input
                )
            self._errors["base"] = "auth"
            return await self._show_config_form(user_input)

        return await self._show_config_form(user_input)

    async def _show_config_form(self, user_input):  # pylint: disable=unused-argument
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        ConfigField.host.name, default=ConfigField.host.value
                    ): str,
                    vol.Required(
                        ConfigField.port.name, default=ConfigField.port.value
                    ): vol.All(vol.Coerce(int), vol.Range(min=1, max=65535)),
                }
            ),
            errors=self._errors,
        )

    async def _test_credentials(self, host, port):  # pylint: disable=unused-argument
        try:
            config = Config(host=host, port=port)
            api_client: ApiClient = ApiClient(
                config, aiohttp_client.async_get_clientsession(self.hass), None
            )
            await api_client.ws_connect()
            await api_client.disconnect()
            return True
        except WebSocketConnectionException as ex:  # pylint: disable=broad-except
            _LOGGER.error(
                "Unable to connect to Baiamonte eufy Bridge: %s", type(ex).__name__
            )
        return False

    async def async_step_reauth(self, user_input=None):
        """initialize captcha flow"""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(self, user_input=None):
        """Re-authenticate via captcha or mfa code"""
        coordinator = self.hass.data[DOMAIN][COORDINATOR]
        if user_input is None:
            if coordinator.config.mfa_required is True:
                return self.async_show_form(
                    step_id="reauth_confirm",
                    data_schema=vol.Schema(
                        {
                            vol.Required(ConfigField.mfa_input.name): str,
                        }
                    ),
                    description_placeholders={
                        "captcha_img": "Enter the multi-factor authentication code"
                    },
                )
            else:
                return self.async_show_form(
                    step_id="reauth_confirm",
                    data_schema=vol.Schema(
                        {
                            vol.Required(ConfigField.captcha_input.name): str,
                        }
                    ),
                    description_placeholders={
                        "captcha_img": '<img id="eufy_security_captcha" src="'
                        + coordinator.config.captcha_img
                        + '"/>'
                    },
                )
        return await self.async_step_user(user_input)
