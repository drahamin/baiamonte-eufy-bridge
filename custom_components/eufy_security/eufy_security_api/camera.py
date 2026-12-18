import asyncio
import datetime
import logging
from collections import deque
from collections.abc import Callable
from enum import Enum
from uuid import uuid4

from .const import (
    GO2RTC_RTSP_PORT,
    QUEUED_C31_START_TIMEOUT_SECONDS,
    STREAM_START_TIMEOUT_SECONDS,
    MessageField,
)
from .event import Event
from .exceptions import (
    CameraRTSPStreamNotEnabled,
    CameraRTSPStreamNotSupported,
    FailedCommandException,
    WebSocketConnectionException,
)
from .owned_preview import OwnedPreviewInput
from .p2p_streamer import P2PStreamer
from .product import Device
from ..snapshot import dated_picture_evidence, product_snapshot_bytes, snapshot_source_has_capture_time

_LOGGER: logging.Logger = logging.getLogger(__package__)


class StreamStatus(Enum):
    """Stream status"""

    IDLE = "idle"
    PREPARING = "preparing"
    STREAMING = "streaming"


class StreamProvider(Enum):
    """Stream provider"""

    RTSP = "{rtsp_stream_url}"  # replace with rtsp url from device
    P2P = (
        "rtsp://{server_address}:{server_port}/{serial_no}"  # replace with stream name
    )


class PTZCommand(Enum):
    """Pan Tilt Zoom Camera Commands"""

    ROTATE360 = 0
    LEFT = 1
    RIGHT = 2
    UP = 3
    DOWN = 4


class Camera(Device):
    """Device as Camera"""

    def __init__(
        self,
        api,
        serial_no: str,
        properties: dict,
        metadata: dict,
        commands: [],
        config,
        is_rtsp_streaming: bool,
        is_p2p_streaming: bool,
        voices: dict,
    ) -> None:
        super().__init__(api, serial_no, properties, metadata, commands)

        self.stream_status: StreamStatus = StreamStatus.IDLE
        self.stream_provider: StreamProvider = None
        self.stream_url: str = None

        self.video_queue = deque()
        self.audio_queue = deque()
        self._snapshot_capture = None
        self._stream_start_lock = asyncio.Lock()
        self._stream_retry_admission_lock = asyncio.Lock()
        self.config = config
        self.voices = voices
        self.image_last_updated = None
        self.snapshot_source = "push_cache" if self.picture_base64 is not None else None
        initial_picture = dated_picture_evidence(self.picture_base64, datetime.datetime.now(datetime.timezone.utc))
        if initial_picture is not None:
            content, self.image_last_updated, self.snapshot_source = initial_picture
            self.properties[MessageField.PICTURE.value] = {**self.picture_base64, "data": content}

        self.stream_future = None
        self.stream_checker = None
        self._live_relay_start = None
        self._owned_preview_input: OwnedPreviewInput | None = None
        self._direct_preview_attempt: str | None = None
        self._p2p_start_attempt: str | None = None
        self._p2p_start_failed = False
        self._stream_generation = 0
        self.stream_stopped_listener = None

        self.p2p_streamer = P2PStreamer(self)

        if self.is_rtsp_enabled is True:
            self.set_stream_provider(StreamProvider.RTSP)
        else:
            self.set_stream_provider(StreamProvider.P2P)

        self.p2p_started_event = asyncio.Event()
        self.rtsp_started_event = asyncio.Event()

        self.stream_debug = None
        self._download_future = None
        self._download_video = bytearray()
        self._download_audio = bytearray()
        self._download_metadata = {}

    @property
    def is_streaming(self) -> bool:
        """Is Camera in Streaming Status"""
        return self.stream_status == StreamStatus.STREAMING

    async def _handle_livestream_started(self, event: Event):
        # automatically find this function for respective event
        _LOGGER.debug("Livestream started")
        if event.data.get("startAttempt") != self._p2p_start_attempt:
            return
        if self.stream_status == StreamStatus.IDLE and self._stream_generation:
            # A command can complete after its caller timed out or stopped it.
            # Do not resurrect the retired capture or its relay worker.
            try:
                async with asyncio.timeout(8):
                    await self.api.stop_livestream(self.product_type, self.serial_no)
            except (
                asyncio.TimeoutError,
                FailedCommandException,
                WebSocketConnectionException,
            ):
                _LOGGER.warning("Bridge did not acknowledge late stream cleanup")
            return
        self.p2p_started_event.set()

    async def _handle_livestream_stopped(self, event: Event):
        # automatically find this function for respective event
        _LOGGER.debug("Livestream stopped")
        if event.data.get("startAttempt") != self._p2p_start_attempt:
            return
        pending = getattr(self, "_owned_preview_input", None)
        if pending is not None:
            pending.close()
            self._owned_preview_input = None
            self._direct_preview_attempt = None
        if self._p2p_start_attempt is not None and self.stream_status == StreamStatus.PREPARING:
            self._p2p_start_failed = True
            self.p2p_started_event.set()
        else:
            self._p2p_start_attempt = None
        self.stream_status = StreamStatus.IDLE
        self.video_queue = deque()
        self.audio_queue = deque()
        if getattr(self, "_snapshot_capture", None) is not None:
            self._snapshot_capture.close()
        if self.stream_stopped_listener is not None:
            await self.stream_stopped_listener()

    async def _handle_livestream_start_failed(self, event: Event):
        attempt = self._p2p_start_attempt
        if attempt is None or event.data.get("startAttempt") != attempt or self.stream_status != StreamStatus.PREPARING:
            return
        self._p2p_start_failed = True
        self.p2p_started_event.set()
        if event.data.get("reason") == "station_busy":
            _LOGGER.info("HomeBase stayed busy during the queued C31 preview")
        else:
            _LOGGER.info("Queued C31 preview failed before media")

    async def _handle_rtsp_livestream_started(self, event: Event):
        # automatically find this function for respective event
        _LOGGER.debug("RTSP livestream started")
        self.rtsp_started_event.set()

    async def _handle_rtsp_livestream_stopped(self, event: Event):
        # automatically find this function for respective event
        _LOGGER.debug("RTSP livestream stopped")
        self.stream_status = StreamStatus.IDLE
        if self.stream_stopped_listener is not None:
            await self.stream_stopped_listener()

    def retire_owned_preview_on_disconnect(self) -> None:
        source = self._owned_preview_input
        if source is None:
            return
        source.close()
        self._owned_preview_input = None
        self._direct_preview_attempt = None
        self._stream_generation += 1
        self._p2p_start_attempt = None
        self._p2p_start_failed = True
        self.p2p_started_event.set()
        self.stream_status = StreamStatus.IDLE
        self.notify_state_update()

    def owned_preview_input(self, attempt: str) -> OwnedPreviewInput | None:
        source = self._owned_preview_input
        if source is not None and source.attempt == attempt and (
            self._p2p_start_attempt == attempt or getattr(self, "_direct_preview_attempt", None) == attempt
        ):
            return source
        return None

    async def _handle_livestream_video_data_received(self, event: Event):
        if self.stream_status != StreamStatus.IDLE:
            source = getattr(self, "_owned_preview_input", None)
            if source is not None:
                # The bridge sends matching start before untagged media on one socket.
                if ((source.attempt == self._p2p_start_attempt
                         or source.attempt == getattr(self, "_direct_preview_attempt", None))
                        and self.p2p_started_event.is_set()
                        and not self._p2p_start_failed):
                    metadata = event.data.get("metadata")
                    codec = metadata.get("videoCodec") if isinstance(metadata, dict) else None
                    source.feed(event.data["buffer"]["data"], codec)
                return
            data = bytearray(event.data["buffer"]["data"])
            self.video_queue.append(data)
            capture = getattr(self, "_snapshot_capture", None)
            if capture is not None:
                metadata = event.data.get("metadata")
                codec = metadata.get("videoCodec") if isinstance(metadata, dict) else None
                capture.feed(data, codec)

    async def _handle_livestream_audio_data_received(self, event: Event):
        pass
        # self.audio_queue.append(bytearray(event.data["buffer"]["data"]))

    def begin_snapshot_capture(self):
        """Copy authorized media and decode only a reported H264/H265 codec."""
        if self._snapshot_capture is not None:
            return None
        from .hevc_snapshot import VideoSnapshot
        # T8170's explicit HEVC format is independently confirmed. Other
        # models wait for the bridge's per-packet codec metadata.
        self._snapshot_capture = VideoSnapshot("hevc" if str(self.model).upper() == "T8170" else None)
        return self._snapshot_capture

    def end_snapshot_capture(self, capture) -> None:
        if self._snapshot_capture is capture:
            self._snapshot_capture = None
        capture.close()

    async def download_recording(self, path: str, cipher_id: int | None) -> dict:
        """Download one HomeBase recording into bounded memory."""
        if "start_download" not in self.commands and not path.startswith("pro-recording:"):
            raise ValueError("This camera does not advertise recording downloads")
        if self._download_future is not None:
            raise RuntimeError("A recording download is already running for this camera")
        self._download_future = asyncio.get_running_loop().create_future()
        self._download_video = bytearray()
        self._download_audio = bytearray()
        self._download_metadata = {}
        try:
            await self.api.start_download(self.serial_no, path, cipher_id)
            return await asyncio.wait_for(self._download_future, timeout=180)
        finally:
            self._download_future = None
            self._download_video = bytearray()
            self._download_audio = bytearray()
            self._download_metadata = {}

    async def _handle_download_started(self, event: Event):
        _LOGGER.debug("Recording download started for %s", self.serial_no)

    async def _handle_download_video_data(self, event: Event):
        if self._download_future is None or self._download_future.done():
            return
        chunk = event.data.get("buffer", {}).get("data", [])
        if len(self._download_video) + len(chunk) > 250 * 1024 * 1024:
            self._download_future.set_exception(ValueError("Recording exceeds 250 MB limit"))
            return
        self._download_video.extend(chunk)
        self._download_metadata.update(event.data.get("metadata", {}))

    async def _handle_download_audio_data(self, event: Event):
        if self._download_future is None or self._download_future.done():
            return
        chunk = event.data.get("buffer", {}).get("data", [])
        if len(self._download_audio) + len(chunk) <= 32 * 1024 * 1024:
            self._download_audio.extend(chunk)
        self._download_metadata.update(event.data.get("metadata", {}))

    async def _handle_download_finished(self, event: Event):
        if self._download_future is not None and not self._download_future.done():
            self._download_future.set_result(
                {
                    "video": bytes(self._download_video),
                    "audio": bytes(self._download_audio),
                    "metadata": dict(self._download_metadata),
                }
            )

    async def _initiate_start_stream(self, stream_type, *, exclusive: bool = False) -> bool:
        self.set_stream_provider(stream_type)
        self.stream_status = StreamStatus.PREPARING
        self._p2p_start_attempt = None
        self.stream_debug = "info - send command to add-on"
        _LOGGER.debug(f"_initiate_start_stream - {self.stream_debug} - {stream_type}")
        event = None
        if stream_type == StreamProvider.P2P:
            event = self.p2p_started_event
            event.clear()
            options = {"exclusive": True} if exclusive else {}
            if await self.api.start_livestream(self.product_type, self.serial_no, **options) is False:
                return False
        else:
            event = self.rtsp_started_event
            event.clear()
            if (
                await self.api.start_rtsp_livestream(self.product_type, self.serial_no)
                is False
            ):
                return False

        try:
            await asyncio.wait_for(event.wait(), STREAM_START_TIMEOUT_SECONDS)
            self.stream_debug = "info - command was done"
            _LOGGER.debug(f"_initiate_start_stream - {self.stream_debug}")
            return True
        except asyncio.TimeoutError:
            self.stream_debug = "error - no first video before startup deadline"
            _LOGGER.debug(f"_initiate_start_stream - {self.stream_debug}")
            return False

    async def _initiate_queued_c31_start(self, attempt: str | None = None) -> bool:
        self.set_stream_provider(StreamProvider.P2P)
        self.stream_status = StreamStatus.PREPARING
        attempt = attempt or uuid4().hex
        self._p2p_start_attempt = attempt
        self._p2p_start_failed = False
        self.p2p_started_event.clear()
        try:
            # One budget includes both acknowledgement and the first media event.
            async with asyncio.timeout(QUEUED_C31_START_TIMEOUT_SECONDS):
                await self.api.start_livestream(self.product_type, self.serial_no, start_attempt=attempt)
                await self.p2p_started_event.wait()
                return not self._p2p_start_failed and self._p2p_start_attempt == attempt
        except TimeoutError:
            self.stream_debug = "error - queued C31 start exceeded its first-frame deadline"
            return False

    async def _check_live_stream(self, *, restart_on_relay_error=True):
        while self.p2p_streamer.retry is None:
            await asyncio.sleep(0.5)

        _LOGGER.debug(f"async_restart_livestream - start - {self.p2p_streamer.retry}")
        async with self._stream_retry_admission_lock:
            if not restart_on_relay_error and asyncio.current_task() is not self.stream_checker:
                return
            if self.stream_status != StreamStatus.IDLE:
                try:
                    await self.stop_livestream(is_internal=True)
                except (WebSocketConnectionException, FailedCommandException):
                    self.stream_status = StreamStatus.IDLE
                    self.stream_debug = "warning - bridge did not acknowledge stream cleanup"
                    _LOGGER.warning("Bridge did not acknowledge expired stream cleanup")

            if restart_on_relay_error and self.p2p_streamer.retry is True:
                _LOGGER.debug(
                    f"async_restart_livestream - start live stream start - {self.p2p_streamer.retry}"
                )
                try:
                    await self.start_livestream()
                except (WebSocketConnectionException, FailedCommandException):
                    self.stream_status = StreamStatus.IDLE
                    self.stream_debug = "warning - bridge did not acknowledge stream retry"
                    _LOGGER.warning("Bridge did not acknowledge livestream retry")
                _LOGGER.debug(
                    f"async_restart_livestream - start live stream end - {self.p2p_streamer.retry}"
                )

    async def start_livestream(
        self, *, on_admitted: Callable[[], None] | None = None, attempt_id: str | None = None,
        single_attempt: bool = False, direct_attempt: str | None = None,
    ) -> bool:
        """Start P2P after this request acquires the product lock."""
        async with self._stream_start_lock:
            if on_admitted is not None:
                on_admitted()
            generation = self._stream_generation
            try:
                if attempt_id is not None:
                    if on_admitted is None or not self.api.queued_c31_livestream:
                        return False
                    self._owned_preview_input = OwnedPreviewInput(attempt_id)
                    started = await self._initiate_queued_c31_start(attempt_id)
                elif direct_attempt is not None:
                    self._direct_preview_attempt = direct_attempt
                    self._owned_preview_input = OwnedPreviewInput(direct_attempt)
                    started = await self._initiate_start_stream(StreamProvider.P2P, exclusive=True)
                elif on_admitted is not None and self.api.queued_c31_livestream:
                    started = await self._initiate_queued_c31_start()
                elif single_attempt:
                    started = await self._initiate_start_stream(StreamProvider.P2P, exclusive=True)
                else:
                    started = await self._initiate_start_stream(StreamProvider.P2P)
            except BaseException as exc:
                if generation == self._stream_generation:
                    code = getattr(exc, "error_code", None)
                    self.stream_debug = "error - bridge stream start: " + (str(code)[:64] if code else type(exc).__name__)
                await self._retire_failed_p2p_start(generation)
                raise
            if started is False:
                await self._retire_failed_p2p_start(generation)
                return False
            if generation != self._stream_generation:
                return False
            if attempt_id is not None or direct_attempt is not None:
                # The authorized HTTP reader owns the only encoder for this start.
                self._live_relay_start = None
                self.stream_future = self.stream_checker = None
            elif on_admitted is not None or single_attempt:
                configured = asyncio.Event()
                self._live_relay_start = (generation, configured)
                self.stream_future = asyncio.create_task(self.p2p_streamer.start(configured))
                self.stream_checker = asyncio.create_task(
                    self._check_live_stream(restart_on_relay_error=False)
                )
            else:
                self._live_relay_start = None
                self.stream_future = asyncio.create_task(self.p2p_streamer.start())
                self.stream_checker = asyncio.create_task(self._check_live_stream())
            self.stream_status = StreamStatus.STREAMING
            return True

    async def wait_for_live_relay(self) -> bool:
        """Require relay readiness for an explicitly started C31 P2P stream."""
        if self.stream_provider != StreamProvider.P2P or self._live_relay_start is None:
            return True
        generation, configured = self._live_relay_start
        return await self.p2p_streamer.wait_for_video(generation, configured, self.stream_future)

    async def _retire_failed_p2p_start(self, generation: int) -> None:
        """Retire failed starts for every caller, including automatic relay retries."""
        if generation != self._stream_generation:
            return
        try:
            async with asyncio.timeout(8):
                await self.stop_livestream()
        except (asyncio.TimeoutError, FailedCommandException, WebSocketConnectionException):
            _LOGGER.warning("Bridge did not acknowledge failed-start retirement")
        finally:
            if self._stream_generation in (generation, generation + 1):
                self.stream_status = StreamStatus.IDLE

    async def stop_livestream(self, is_internal=False):
        """Process stop p2p livestream call"""
        if not is_internal:
            self._stream_generation += 1
            self.p2p_streamer.retry = False
            # Stop a checker that may already be waiting to reconnect. Cancelling
            # only the HTTP relay does not cancel its separate retry task.
            current = asyncio.current_task()
            for task in (self.stream_checker, self.stream_future):
                if task is not None and task is not current and not task.done():
                    task.cancel()
        pending = getattr(self, "_owned_preview_input", None)
        if pending is not None:
            pending.close()
            self._owned_preview_input = None
        self._direct_preview_attempt = None
        attempt = self._p2p_start_attempt
        self._p2p_start_attempt = None
        if attempt is not None and self.stream_status == StreamStatus.PREPARING:
            self._p2p_start_failed = True
            self.p2p_started_event.set()
        try:
            # Send even if locally idle: the remote start may have arrived late.
            if attempt is not None:
                await self.api.stop_livestream(self.product_type, self.serial_no, start_attempt=attempt)
            else:
                await self.api.stop_livestream(self.product_type, self.serial_no)
        finally:
            self.stream_status = StreamStatus.IDLE
            self.video_queue.clear()
            self.audio_queue.clear()

    async def start_rtsp_livestream(self) -> bool:
        """Start RTSP and retire failures before another source can start."""
        async with self._stream_start_lock:
            generation = self._stream_generation
            try:
                started = await self._initiate_start_stream(StreamProvider.RTSP)
            except BaseException:
                await self._retire_failed_rtsp_start(generation)
                raise
            if started is False:
                await self._retire_failed_rtsp_start(generation)
                return False
            if generation != self._stream_generation:
                return False
            self.stream_status = StreamStatus.STREAMING
            return True

    async def _retire_failed_rtsp_start(self, generation: int) -> None:
        """Retire only this failed RTSP start while its start mutex is held."""
        if generation != self._stream_generation:
            return
        self._stream_generation += 1
        try:
            async with asyncio.timeout(8):
                await self.stop_rtsp_livestream()
        except (asyncio.TimeoutError, FailedCommandException, WebSocketConnectionException):
            _LOGGER.warning("Bridge did not acknowledge failed RTSP-start retirement")
        finally:
            if self._stream_generation == generation + 1:
                self.stream_status = StreamStatus.IDLE

    async def stop_rtsp_livestream(self):
        """Process stop rtsp livestream call"""
        await self.api.stop_rtsp_livestream(self.product_type, self.serial_no)

    async def ptz(self, direction: str) -> None:
        """Parameterized PTZ function"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand[direction].value
        )

    async def ptz_up(self) -> None:
        """Look up"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand.UP.value
        )

    async def ptz_down(self) -> None:
        """Look down"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand.DOWN.value
        )

    async def ptz_left(self) -> None:
        """Look left"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand.LEFT.value
        )

    async def ptz_right(self) -> None:
        """Look right"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand.RIGHT.value
        )

    async def ptz_360(self) -> None:
        """Look around 360 degrees"""
        await self.api.pan_and_tilt(
            self.product_type, self.serial_no, PTZCommand.ROTATE360.value
        )

    async def preset_position(self, position: int) -> None:
        """Set preset position"""
        await self.api.preset_position(self.product_type, self.serial_no, position)

    async def save_preset_position(self, position: int) -> None:
        """Save new preset position"""
        await self.api.save_preset_position(self.product_type, self.serial_no, position)

    async def delete_preset_position(self, position: int) -> None:
        """Delete existing preset position"""
        await self.api.delete_preset_position(
            self.product_type, self.serial_no, position
        )

    async def calibrate(self) -> None:
        """Calibrate camera"""
        await self.api.calibrate(self.product_type, self.serial_no)

    async def quick_response(self, voice_id: int) -> None:
        """Quick response message to camera"""
        await self.api.quick_response(self.product_type, self.serial_no, voice_id)

    @property
    def is_rtsp_supported(self) -> bool:
        """Returns True if camera supports RTSP stream"""
        return self.has(MessageField.RTSP_STREAM.value)

    @property
    def is_rtsp_enabled(self) -> bool:
        """Returns True if RTSP stream is configured and enabled for camera"""
        return (
            False
            if self.is_rtsp_supported is False
            else self.properties.get(MessageField.RTSP_STREAM.value)
        )

    @property
    def rtsp_stream_url(self) -> str:
        """Returns RTSP stream URL from physical device"""
        return self.properties.get(MessageField.RTSP_STREAM_URL.value)

    @property
    def picture_base64(self) -> str:
        """Returns picture bytes in base64 format"""
        return self.properties.get(MessageField.PICTURE.value)

    @property
    def picture_bytes(self):
        """Returns picture bytes in base64 format"""
        value = self.picture_base64["data"]
        if isinstance(value, dict):
            value = value.get("data", [])
        return bytes(value)

    def set_stream_provider(self, stream_provider: StreamProvider) -> None:
        """Set stream provider for camera instance"""
        self.stream_provider = stream_provider
        url = self.stream_provider.value

        if self.stream_provider == StreamProvider.RTSP:
            if self.is_rtsp_enabled is False:
                if self.is_rtsp_supported is False:
                    raise CameraRTSPStreamNotSupported(self.name)
                raise CameraRTSPStreamNotEnabled(self.name)

            self.stream_url = url.replace("{rtsp_stream_url}", self.rtsp_stream_url)

        elif self.stream_provider == StreamProvider.P2P:
            url = url.replace("{serial_no}", str(self.serial_no))
            url = url.replace("{server_address}", str(self.config.rtsp_server_address))
            url = url.replace("{server_port}", str(GO2RTC_RTSP_PORT))
            self.stream_url = url
        _LOGGER.debug("Selected %s stream provider", self.stream_provider.name)

    async def _handle_property_changed(self, event: Event):
        property_name = event.data[MessageField.NAME.value]
        previous_value = self.properties.get(property_name)
        if property_name == MessageField.PICTURE.value:
            dated = dated_picture_evidence(event.data.get(MessageField.VALUE.value), datetime.datetime.now(datetime.timezone.utc))
            if dated is not None:
                content, captured, source = dated
                current = self.image_last_updated
                if isinstance(current, datetime.datetime) and current.tzinfo is None:
                    current = current.replace(tzinfo=datetime.timezone.utc)
                if (isinstance(current, datetime.datetime) and current >= captured
                        and snapshot_source_has_capture_time(getattr(self, "snapshot_source", None))
                        and product_snapshot_bytes(self) is not None):
                    return
                await super()._handle_property_changed(event)
                # Retain compact bytes, not a multi-million-entry JSON Buffer
                # array that every camera/image attribute render would recopy.
                self.properties[property_name] = {**event.data[MessageField.VALUE.value], "data": content}
                self.image_last_updated = captured
                self.snapshot_source = source
                return
        if (property_name == MessageField.PICTURE.value
                and isinstance(self.image_last_updated, datetime.datetime)
                and snapshot_source_has_capture_time(getattr(self, "snapshot_source", None))
                and product_snapshot_bytes(self) is not None):
            # Websocket pictures have no capture time. A changed/replayed cover
            # cannot outrank verified pixels merely by arriving later. Dated
            # event reconciliation and explicit captures update properties directly.
            return
        await super()._handle_property_changed(event)
        _LOGGER.debug(
            "camera _handle_property_changed - %s", property_name
        )

        if (
            property_name == MessageField.PICTURE.value
            and event.data[MessageField.VALUE.value] != previous_value
        ):
            # The bridge replays current properties when it connects. Do not call
            # an unchanged, potentially old cover image fresh. A genuinely
            # changed picture still rotates HA's camera token immediately.
            self.image_last_updated = datetime.datetime.now(datetime.timezone.utc)
            self.snapshot_source = "push_event"
