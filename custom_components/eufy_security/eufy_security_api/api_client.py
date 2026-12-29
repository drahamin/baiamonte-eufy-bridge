"""Module to initialize client"""

from __future__ import annotations

import asyncio
import json
import logging
from enum import Enum
from typing import Any

import aiohttp

from .camera import Camera
from .const import (
    SCHEMA_VERSION,
    EventNameToHandler,
    EventSourceType,
    MessageField,
    ProductCommand,
    ProductType,
)
from .event import Event
from .exceptions import (
    CaptchaRequiredException,
    DriverNotConnectedException,
    FailedCommandException,
    IncompatibleVersionException,
    MultiFactorCodeRequiredException,
    UnexpectedMessageTypeException,
    UnknownEventSourceException,
    WebSocketConnectionException,
)
from .outgoing_message import OutgoingMessage, OutgoingMessageType
from .product import Device, GuestCamera, Product, Station
from .web_socket_client import WebSocketClient

_LOGGER: logging.Logger = logging.getLogger(__package__)


class ApiClient:
    """Client to communicate with eufy-security-ws over websocket connection"""

    def __init__(
        self, config, session: aiohttp.ClientSession, on_error_callback
    ) -> None:
        self._config = config
        self._client: WebSocketClient = WebSocketClient(
            self._config.host,
            self._config.port,
            session,
            self._on_open,
            self._on_message,
            self._on_close,
            self._on_error,
        )
        self._on_error_callback = on_error_callback
        self._result_futures: dict[str, asyncio.Future] = {}
        self.queued_c31_livestream = False
        self._devices: dict = None
        self._stations: dict = None
        self._pending_product_events: list[Event] = []
        self._inventory_listeners = set()
        self._inventory_lock = asyncio.Lock()
        self._inventory_retry_at = {}
        self._inventory_removed = set()
        self.inventory_diagnostics = {"added": 0, "deferred": 0, "removed": 0, "checks": 0}

        self._captcha_future: asyncio.Future[dict] = (
            asyncio.get_running_loop().create_future()
        )
        self._mfa_future: asyncio.Future[dict] = (
            asyncio.get_running_loop().create_future()
        )

    @property
    def devices(self) -> dict:
        """initialized devices"""
        return self._devices

    @property
    def stations(self) -> dict:
        """initialized stations"""
        return self._stations

    async def ws_connect(self):
        """set initial websocket connection"""
        await self._client.connect()

    async def connect(self):
        """Set up web socket connection and set products"""
        await self.ws_connect()
        await self._set_schema(SCHEMA_VERSION)
        await self._set_products()

    async def _check_interactive_mode(self):
        # driver is not connected, wait for captcha event
        try:
            _LOGGER.debug("_check_interactive_mode 1")
            await asyncio.wait_for(self._captcha_future, timeout=10)
            event = self._captcha_future.result()
            raise CaptchaRequiredException(
                event.data[MessageField.CAPTCHA_ID.value],
                event.data[MessageField.CAPTCHA_IMG.value],
            )
        except (asyncio.exceptions.TimeoutError, asyncio.exceptions.CancelledError):
            pass
        _LOGGER.debug("_check_interactive_mode 2")
        # driver is not connected and captcha exception is not thrown, wait for mfa event
        try:
            _LOGGER.debug("_check_interactive_mode 3")
            await asyncio.wait_for(self._mfa_future, timeout=5)
            event = self._mfa_future.result()
            raise MultiFactorCodeRequiredException()
        except (
            asyncio.exceptions.TimeoutError,
            asyncio.exceptions.CancelledError,
        ) as exc:
            _LOGGER.debug("_check_interactive_mode 4")
            await self._connect_driver()
            raise DriverNotConnectedException() from exc

    async def _set_products(self) -> None:
        _LOGGER.debug("_set_products 1")
        self._captcha_future = asyncio.get_running_loop().create_future()
        self._mfa_future = asyncio.get_running_loop().create_future()
        result = await self._start_listening()
        capabilities = result[MessageField.STATE.value].get("capabilities")
        self._homebase_cloud_query_supported = (
            isinstance(capabilities, dict) and capabilities.get("homeBaseCloudQuery") is True
        )
        self.queued_c31_livestream = (
            isinstance(capabilities, dict) and capabilities.get("queuedC31Livestream") is True
        )
        _LOGGER.debug("_set_products 2")

        if (
            result[MessageField.STATE.value][EventSourceType.driver.name][
                MessageField.CONNECTED.value
            ]
            is False
        ):
            await self._check_interactive_mode()

        self._devices = await self._get_products(
            ProductType.device, result[MessageField.STATE.value]["devices"]
        )
        self._stations = await self._get_products(
            ProductType.station, result[MessageField.STATE.value]["stations"]
        )
        pending_events, self._pending_product_events = (
            self._pending_product_events,
            [],
        )
        for event in pending_events:
            await self._handle_event(event, replay=True)

    async def _get_products(self, product_type: ProductType, products: list) -> dict:
        """Build product inventory with bounded bridge request concurrency."""
        # Two products at a time keeps the current 53-product estate's bridge
        # bootstrap moving without competing with Core startup, MQTT and other
        # integrations. Requests inside each product remain sequential.
        semaphore = asyncio.Semaphore(2)

        async def build_product(serial_no: str):
            async with semaphore:
                try:
                    async with asyncio.timeout(20):
                        product = await self._build_product(product_type, serial_no)
                except (asyncio.TimeoutError, WebSocketConnectionException) as exc:
                    _LOGGER.warning(
                        "Deferred one Eufy %s during bounded inventory: %s",
                        product_type.name,
                        type(exc).__name__,
                    )
                    product = None
                return serial_no, product

        entries = await asyncio.gather(
            *(build_product(serial_no) for serial_no in products)
        )
        return {
            serial_no: product
            for serial_no, product in entries
            if product is not None
        }

    async def _build_product(self, product_type: ProductType, serial_no: str):
        """Build one product from bridge properties, metadata and commands."""
        product: Product = None
        # Product construction is already bounded to three concurrent products
        # in ``_get_products``. Keep each product's reads sequential so a large
        # camera account cannot create a twelve-request reconnect burst that
        # starves Home Assistant's event loop.
        properties = await self._get_properties(product_type, serial_no)
        metadata = await self._get_metadata(product_type, serial_no)
        commands = await self._get_commands(product_type, serial_no)

        if product_type == ProductType.device:
            if ProductCommand.start_livestream.name in commands:
                is_rtsp_streaming = await self._get_is_rtsp_streaming(
                    product_type, serial_no
                )
                is_p2p_streaming = await self._get_is_p2p_streaming(
                    product_type, serial_no
                )
                voices = await self._get_voices(product_type, serial_no)
                product = Camera(
                    self,
                    serial_no,
                    properties,
                    metadata,
                    commands,
                    self._config,
                    is_rtsp_streaming,
                    is_p2p_streaming,
                    voices,
                )
            elif properties.get("guestSavedImage") is True:
                product = GuestCamera(self, serial_no, properties, metadata, commands)
            else:
                product = Device(self, serial_no, properties, metadata, commands)
        else:
            properties[MessageField.CONNECTED.value] = await self._get_is_connected(
                product_type, serial_no
            )
            metadata[MessageField.CONNECTED.value] = {
                "key": MessageField.CONNECTED.value,
                "name": MessageField.CONNECTED.value,
                "label": "Connected",
                "readable": True,
                "writeable": False,
                "type": "boolean",
            }
            product = Station(self, serial_no, properties, metadata, commands)

        return product

    def add_inventory_listener(self, listener):
        self._inventory_listeners.add(listener)
        return lambda: self._inventory_listeners.discard(listener)

    async def reconcile_inventory(self):
        """Recover at most two products per sweep; preserve existing objects and snapshots."""
        if self._inventory_lock.locked() or not self.available:
            return
        async with self._inventory_lock:
            result = await self._send_message_get_response(OutgoingMessage(OutgoingMessageType.get_inventory))
            if result.get("connected") is not True:
                return
            self.inventory_diagnostics["checks"] += 1
            now = asyncio.get_running_loop().time()
            pending = []
            for kind in (ProductType.station, ProductType.device):
                products = self._stations if kind is ProductType.station else self._devices
                rows = result.get(kind.value + "s", [])
                if not isinstance(rows, list):
                    continue
                for serial in rows[:512]:
                    key = (kind.value, serial) if isinstance(serial, str) else None
                    if key and serial not in products and key not in self._inventory_removed and now >= self._inventory_retry_at.get(key, 0):
                        pending.append((kind, serial))
            added = {"device": {}, "station": {}}
            # The same two product limit as startup; per-product requests stay sequential.
            for kind, serial in pending[:2]:
                key = (kind.value, serial)
                try:
                    async with asyncio.timeout(20):
                        product = await self._build_product(kind, serial)
                except (asyncio.TimeoutError, WebSocketConnectionException, FailedCommandException):
                    self._inventory_retry_at[key] = now + 120
                    self.inventory_diagnostics["deferred"] += 1
                    continue
                if key in self._inventory_removed:
                    continue
                products = self._stations if kind is ProductType.station else self._devices
                products[serial] = product
                added[kind.value][serial] = product
                self._inventory_retry_at.pop(key, None)
                self.inventory_diagnostics["added"] += 1
            # Never let bad discovery replies grow retry memory without limit.
            while len(self._inventory_retry_at) > 512:
                self._inventory_retry_at.pop(next(iter(self._inventory_retry_at)))
            connections = result.get("connections")
            if not isinstance(connections, dict):
                connections = {}
            for serial, diagnostic in list(connections.items())[:512]:
                product = self._stations.get(serial)
                if product is not None and isinstance(diagnostic, dict):
                    reason = diagnostic.get("reason")
                    if reason in {"connected", "peer-closed", "timed-out", "local", "idle-sleep", "socket-closed"}:
                        updated_at = diagnostic.get("updatedAt")
                        if product.connection_reason != reason or product.connection_updated_at != updated_at:
                            product.connection_reason = reason
                            product.connection_updated_at = updated_at
                            product.notify_state_update()
            if any(added.values()):
                for listener in tuple(self._inventory_listeners):
                    try:
                        listener(added["device"], added["station"])
                    except Exception as exc:
                        _LOGGER.error("A recovered-product listener failed: %s", type(exc).__name__)

    async def set_captcha_and_connect(self, captcha_id: str, captcha_input: str):
        """Set captcha set products"""
        await self._set_captcha(captcha_id, captcha_input)
        await asyncio.sleep(30)
        # await self._set_products()

    async def set_mfa_and_connect(self, mfa_input: str):
        """Set mfa code set products"""
        await self._set_mfa_code(mfa_input)
        await asyncio.sleep(30)
        # await self._set_products()

    # server level commands
    async def _start_listening(self):
        return await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.start_listening)
        )

    async def _set_schema(self, schema_version: int) -> None:
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.set_api_schema, schema_version=schema_version
            )
        )

    # driver level commands
    async def _disconnect_driver(self) -> None:
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.disconnect)
        )

    async def _connect_driver(self) -> None:
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.connect)
        )

    async def set_log_level(self, log_level: str) -> None:
        """set log level of websocket server"""
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.set_log_level, log_level=log_level)
        )

    async def poll_refresh(self) -> None:
        """Poll cloud data for latest changes"""
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.poll_refresh)
        )

    async def get_history_events(
        self,
        start_timestamp_ms: int,
        end_timestamp_ms: int,
        event_filter: dict,
        max_results: int,
    ) -> list[dict]:
        """Read the authenticated account's recording index."""
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_history_events,
                start_timestamp_ms=start_timestamp_ms,
                end_timestamp_ms=end_timestamp_ms,
                event_filter=event_filter,
                max_results=max_results,
            )
        )
        return result.get(MessageField.EVENTS.value, [])

    async def _set_captcha(self, captcha_id: str, captcha_input: str) -> None:
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.set_captcha,
                captcha_id=captcha_id,
                captcha_input=captcha_input,
            )
        )

    async def _set_mfa_code(self, mfa_input: str) -> None:
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.set_verify_code, verify_code=mfa_input)
        )

    # product (both device and station) level commands
    async def _get_metadata(self, product_type: ProductType, serial_no: str) -> dict:
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_properties_metadata,
                domain=product_type.name,
                serial_no=serial_no,
            )
        )
        return result[MessageField.PROPERTIES.value]

    async def _get_properties(self, product_type: ProductType, serial_no: str) -> dict:
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_properties,
                domain=product_type.name,
                serial_no=serial_no,
            )
        )
        return result[MessageField.PROPERTIES.value]

    async def _get_commands(self, product_type: ProductType, serial_no: str) -> dict:
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_commands,
                domain=product_type.name,
                serial_no=serial_no,
            )
        )
        return result[MessageField.COMMANDS.value]

    async def set_property(
        self, product_type: ProductType, serial_no: str, name: str, value: Any
    ) -> None:
        """Process set property call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.set_property,
                domain=product_type.name,
                serial_no=serial_no,
                name=name,
                value=value,
            )
        )

    async def trigger_alarm(
        self, product_type: ProductType, serial_no: str, duration: int
    ) -> None:
        """Process trigger alarm call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.trigger_alarm,
                domain=product_type.name,
                serial_no=serial_no,
                seconds=duration,
            )
        )

    async def reset_alarm(self, product_type: ProductType, serial_no: str) -> None:
        """Process reset alarm call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.reset_alarm,
                domain=product_type.name,
                serial_no=serial_no,
            )
        )

    # device level commands
    async def pan_and_tilt(
        self, product_type: ProductType, serial_no: str, direction: int
    ) -> None:
        """Process start pan tilt rotate zoom"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.pan_and_tilt,
                serial_no=serial_no,
                direction=direction,
            )
        )

    async def preset_position(
        self, product_type: ProductType, serial_no: str, position: int
    ) -> None:
        """Process preset position call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.preset_position,
                serial_no=serial_no,
                position=position,
            )
        )

    async def save_preset_position(
        self, product_type: ProductType, serial_no: str, position: int
    ) -> None:
        """Process save preset position call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.save_preset_position,
                serial_no=serial_no,
                position=position,
            )
        )

    async def delete_preset_position(
        self, product_type: ProductType, serial_no: str, position: int
    ) -> None:
        """Process delete preset position call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.delete_preset_position,
                serial_no=serial_no,
                position=position,
            )
        )

    async def start_rtsp_livestream(
        self, product_type: ProductType, serial_no: str
    ) -> None:
        """Process start rtsp livestream call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.start_rtsp_livestream, serial_no=serial_no
            )
        )

    async def calibrate(self, product_type: ProductType, serial_no: str) -> None:
        """Process calibrate camera call"""
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.calibrate, serial_no=serial_no)
        )

    async def stop_rtsp_livestream(
        self, product_type: ProductType, serial_no: str
    ) -> None:
        """Process stop rtsp livestream call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.stop_rtsp_livestream, serial_no=serial_no
            )
        )

    async def _get_is_rtsp_streaming(
        self, product_type: ProductType, serial_no: str
    ) -> bool:
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.is_rtsp_livestreaming, serial_no=serial_no
            )
        )
        return result[MessageField.LIVE_STREAMING.value]

    async def _get_is_connected(
        self, product_type: ProductType, serial_no: str
    ) -> bool:
        result = await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.is_connected, serial_no=serial_no)
        )
        return result[MessageField.CONNECTED.value]

    async def start_livestream(
        self, product_type: ProductType, serial_no: str, *, start_attempt: str | None = None,
        exclusive: bool = False,
    ) -> None:
        """Start a legacy, exclusive or request-owned P2P livestream."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.start_livestream, serial_no=serial_no, start_attempt=start_attempt,
                exclusive=exclusive or None,
            )
        )

    async def stop_livestream(
        self, product_type: ProductType, serial_no: str, *, start_attempt: str | None = None
    ) -> None:
        """Stop this client’s P2P livestream or matching queued request."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.stop_livestream, serial_no=serial_no, start_attempt=start_attempt
            )
        )

    async def _get_is_p2p_streaming(
        self, product_type: ProductType, serial_no: str
    ) -> bool:
        result = await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.is_livestreaming, serial_no=serial_no)
        )
        return result[MessageField.LIVE_STREAMING.value]

    async def _get_voices(self, product_type: ProductType, serial_no: str) -> dict:
        result = await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_voices,
                domain=product_type.name,
                serial_no=serial_no,
            )
        )
        return result[MessageField.VOICES.value]

    async def quick_response(
        self, product_type: ProductType, serial_no: str, voice_id: int
    ) -> None:
        """Process quick response for doorbell"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.quick_response,
                serial_no=serial_no,
                voice_id=voice_id,
            )
        )

    async def snooze(
        self,
        product_type: ProductType,
        serial_no: str,
        snooze_time: int,
        snooze_chime: bool,
        snooze_motion: bool,
        snooze_homebase: bool,
    ) -> None:
        """Process snooze for devices ans stations"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.snooze,
                serial_no=serial_no,
                snooze_time=snooze_time,
                snooze_chime=snooze_chime,
                snooze_motion=snooze_motion,
                snooze_homebase=snooze_homebase,
            )
        )

    async def verify_pin(
        self, product_type: ProductType, serial_no: str, pin: str
    ) -> None:
        """verify pin for safe product"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.verify_pin, serial_no=serial_no, pin=pin
            )
        )

    async def unlock(self, product_type: ProductType, serial_no: str) -> None:
        """unlock for safe product"""
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.unlock, serial_no=serial_no)
        )

    # station level commands

    async def capture_live_snapshot(self, serial_no: str, device_serial_no: str) -> dict:
        """Request one explicit Pro RTC still; the worker closes before responding."""
        return await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.capture_live_snapshot,
                            serial_no=serial_no, device_serial_no=device_serial_no),
            response_timeout=65,
        )

    async def homebase_cloud_query(self, request: dict) -> dict:
        """Call the bridge's validated inventory diagnostic, when the bridge advertises it."""
        if not getattr(self, "_homebase_cloud_query_supported", False):
            return {"status": "bridge_update_required"}
        message = OutgoingMessage(OutgoingMessageType.query_homebase_cloud)
        message.content["request"] = request
        return await self._send_message_get_response(message, response_timeout=20)

    async def get_storage_info(self, serial_no: str) -> None:
        """Request current HomeBase storage information."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.get_storage_info,
                serial_no=serial_no,
            )
        )

    async def download_image(self, serial_no: str, file: str) -> None:
        """Request a HomeBase-managed evidence image."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.download_image,
                serial_no=serial_no,
                file=file,
            )
        )

    async def start_download(
        self, serial_no: str, path: str, cipher_id: int | None = None
    ) -> None:
        """Start an encrypted recording download for a camera."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.start_download,
                serial_no=serial_no,
                path=path,
                cipher_id=cipher_id,
            ),
            # The Web helper can use up to 158 seconds for transport/cleanup,
            # then 65 seconds for full decode and two seconds for child exit.
            response_timeout=235 if path.startswith("pro-recording:") else 30,
        )

    async def database_query_local(
        self,
        serial_no: str,
        serial_numbers: list[str],
        start_date: str,
        end_date: str,
        event_type: int = 0,
        detection_type: int = 0,
        storage_type: int = 0,
        *,
        paginate_day: bool = False,
    ) -> None:
        """Ask a compatible HomeBase for detailed local record metadata."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.database_query_local,
                serial_no=serial_no,
                serial_numbers=serial_numbers,
                start_date=start_date,
                end_date=end_date,
                event_type=event_type,
                detection_type=detection_type,
                storage_type=storage_type,
                paginate_day=True if paginate_day else None,
            )
        )

    async def database_query_aic_events(
        self, serial_no: str, start_date: str, end_date: str, count: int = 100
    ) -> None:
        """Ask a HomeBase Pro for the current app's AIC evidence collections."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.database_query_aic_events,
                serial_no=serial_no,
                start_date=start_date,
                end_date=end_date,
                count=count,
            )
        )

    async def database_query_by_date(
        self,
        serial_no: str,
        serial_numbers: list[str],
        start_date: str,
        end_date: str,
        event_type: int = 0,
        detection_type: int = 0,
        storage_type: int = 0,
    ) -> None:
        """Ask a compatible HomeBase for its date-indexed local records."""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.database_query_by_date,
                serial_no=serial_no,
                serial_numbers=serial_numbers,
                start_date=start_date,
                end_date=end_date,
                event_type=event_type,
                detection_type=detection_type,
                storage_type=storage_type,
            )
        )

    async def chime(
        self, product_type: ProductType, serial_no: str, ringtone: int
    ) -> None:
        """Process chme call"""
        await self._send_message_get_response(
            OutgoingMessage(
                OutgoingMessageType.chime, serial_no=serial_no, ringtone=ringtone
            )
        )

    async def reboot(self, product_type: ProductType, serial_no: str) -> None:
        """Process reboot call"""
        await self._send_message_get_response(
            OutgoingMessage(OutgoingMessageType.reboot, serial_no=serial_no)
        )

    async def _on_message(self, message: dict) -> None:
        _LOGGER.debug(
            "Received bridge message type %s",
            message.get(MessageField.TYPE.value, "unknown"),
        )
        if message[MessageField.TYPE.value] == IncomingMessageType.result.name:
            future = self._result_futures.get(
                message.get(MessageField.MESSAGE_ID.value, -1), None
            )

            if future is None:
                return

            if future.done():
                return
            if message[MessageField.SUCCESS.value]:
                future.set_result(message[IncomingMessageType.result.name])
                return

            future.set_exception(
                FailedCommandException(
                    message[MessageField.MESSAGE_ID.value],
                    message[MessageField.ERROR_CODE.value],
                    message,
                )
            )
        elif message[MessageField.TYPE.value] == IncomingMessageType.event.name:
            event: Event = Event(
                type=message[IncomingMessageType.event.name][
                    IncomingMessageType.event.name
                ],
                data=message[IncomingMessageType.event.name],
            )
            await self._handle_event(event)
        elif message[MessageField.TYPE.value] == IncomingMessageType.version.name:
            if SCHEMA_VERSION > message["maxSchemaVersion"]:
                raise IncompatibleVersionException(
                    message["maxSchemaVersion"], SCHEMA_VERSION
                )
        else:
            raise UnexpectedMessageTypeException(message)

    async def _handle_event(self, event: Event, *, replay: bool = False):
        if event.data[MessageField.SOURCE.value] in [
            EventSourceType.station.name,
            EventSourceType.device.name,
        ]:
            # The bridge can publish connected/property events immediately after
            # start_listening, before the bounded product inventory has finished.
            # Defer that short burst instead of killing the WebSocket event worker.
            plural_product = "_" + event.data[MessageField.SOURCE.value] + "s"
            products = self.__dict__[plural_product]
            serial_no = event.data.get(MessageField.SERIAL_NO.value) or event.data.get(event.data[MessageField.SOURCE.value])
            if isinstance(serial_no, dict):
                serial_no = serial_no.get("serialNumber")
            if not isinstance(serial_no, str):
                return
            kind = event.data[MessageField.SOURCE.value]
            if event.type in {"device removed", "station removed"}:
                self._inventory_removed.add((kind, serial_no))
                if products and serial_no in products:
                    products[serial_no].retired = True
                    products[serial_no].notify_state_update()
                self.inventory_diagnostics["removed"] += 1
                return
            if event.type in {"device added", "station added"}:
                self._inventory_removed.discard((kind, serial_no))
                if products and serial_no in products:
                    products[serial_no].retired = False
                    products[serial_no].notify_state_update()
                return
            if products is None:
                if len(self._pending_product_events) >= 512:
                    self._pending_product_events.pop(0)
                self._pending_product_events.append(event)
                _LOGGER.debug(
                    "Deferred pre-inventory Eufy %s event for replay",
                    event.type,
                )
                return
            product = products.get(serial_no)
            if product is None:
                _LOGGER.debug(
                    "Ignored Eufy %s event for a product omitted from inventory",
                    event.type,
                )
                return
            detection_listener = getattr(self, "camera_detection_listener", None)
            if (
                not replay
                and detection_listener is not None
                and isinstance(product, Camera)
                and not product.retired
                and event.type == "property changed"
                and event.data.get("name") in {"motionDetected", "personDetected", "petDetected", "ringing"}
                and event.data.get("value") is True
                and product.properties.get(event.data["name"]) is not True
            ):
                detection_listener(product)
            await product.process_event(event)
        elif event.data[MessageField.SOURCE.value] in [
            EventSourceType.driver.name,
            EventSourceType.server.name,
        ]:
            # handle driver or server specific events locally
            await self._process_driver_event(event)
        else:
            raise UnknownEventSourceException(event)

    async def _process_driver_event(self, event: Event):
        """Process driver level events"""
        if event.type == EventNameToHandler.captcha_request.value:
            self._captcha_future.set_result(event)
        if event.type == EventNameToHandler.verify_code.value:
            self._mfa_future.set_result(event)

    async def _on_open(self) -> None:
        _LOGGER.debug("on_open - executed")

    def _retire_owned_previews(self) -> None:
        self.queued_c31_livestream = False
        for product in (self._devices or {}).values():
            if isinstance(product, Camera):
                product.retire_owned_preview_on_disconnect()

    def _on_close(self, future=None) -> None:
        self._retire_owned_previews()
        exception = (
            future.exception()
            if future is not None and future.done() and not future.cancelled()
            else None
        )
        _LOGGER.debug(
            "Bridge WebSocket closed%s", " with an error" if exception else ""
        )
        for pending in self._result_futures.values():
            if not pending.done():
                pending.set_exception(
                    WebSocketConnectionException("Bridge WebSocket connection closed")
                )
        self._result_futures.clear()
        if self._on_error_callback is not None:
            self._on_error_callback(future)

    async def _on_error(self, error: str) -> None:
        _LOGGER.error("Bridge WebSocket error: %s", type(error).__name__)
        raise WebSocketConnectionException(error)

    async def _send_message_get_response(self, message: OutgoingMessage, *, response_timeout: float = 30) -> dict:
        future: "asyncio.Future[dict]" = asyncio.get_running_loop().create_future()
        self._result_futures[message.id] = future
        try:
            await self.send_message(message.content)
            return await asyncio.wait_for(future, timeout=response_timeout)
        except asyncio.TimeoutError as exc:
            raise WebSocketConnectionException(
                "Timed out waiting for the eufy bridge response"
            ) from exc
        finally:
            self._result_futures.pop(message.id, None)

    async def send_message(self, message: dict) -> None:
        """send message to websocket api"""
        await self._client.send_message(json.dumps(message))

    async def disconnect(self):
        """Disconnect the web socket and destroy it"""
        self._on_error_callback = None
        self._retire_owned_previews()
        self._inventory_listeners.clear()
        for future in self._result_futures.values():
            if not future.done():
                future.cancel()
        self._result_futures.clear()
        await self._client.disconnect()
        self._client = None

    @property
    def available(self) -> bool:
        return self._client is not None and self._client.available


class IncomingMessageType(Enum):
    """Incoming message types"""

    version = "version"
    result = "result"
    event = "event"
