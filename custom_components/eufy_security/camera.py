from __future__ import annotations

from .discovery import setup_inventory_platform

import asyncio
import base64
import contextlib
import logging
from collections import deque
from datetime import datetime, timedelta, timezone

from aiohttp.web import HTTPServiceUnavailable, StreamResponse
from haffmpeg.camera import CameraMjpeg
from homeassistant.components import ffmpeg
from homeassistant.components.camera import Camera, CameraEntityFeature
from homeassistant.components.ffmpeg import DATA_FFMPEG
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import entity_platform
from homeassistant.helpers.aiohttp_client import async_aiohttp_proxy_stream
from homeassistant.helpers.entity_platform import AddEntitiesCallback
import voluptuous as vol

from . import _require_admin
from .const import COORDINATOR, DOMAIN, Schema
from .coordinator import EufySecurityDataUpdateCoordinator
from .entity import EufySecurityEntity
from .eufy_security_api.camera import StreamProvider, StreamStatus
from .eufy_security_api.const import STREAM_START_TIMEOUT_SECONDS, STREAM_TIMEOUT_SECONDS
from .eufy_security_api.exceptions import (
    FailedCommandException,
    WebSocketConnectionException,
)
from .eufy_security_api.metadata import Metadata
from .eufy_security_api.owned_preview import BOUNDARY, OUTPUT_CHUNK_BYTES, open_owned_mjpeg
from .stored_event_snapshot import camera_reachability
from .snapshot import (
    background_capture_has_power,
    enhance_dashboard_snapshot,
    is_valid_snapshot,
    product_snapshot_bytes,
    snapshot_capture_interval,
    snapshot_dimensions,
    snapshot_is_small_motion_cover,
    snapshot_needs_recovery,
    snapshot_source_has_capture_time,
)

_LOGGER: logging.Logger = logging.getLogger(__package__)
_C31_LIVE_ADMISSION_SECONDS = 5
_OWNED_PREVIEW_CANCEL_WINDOW_SECONDS = 90


async def async_setup_entry(
    hass: HomeAssistant,
    config_entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Setup camera entities."""
    coordinator: EufySecurityDataUpdateCoordinator = hass.data[DOMAIN][COORDINATOR]
    def build(devices, stations):
        product_properties = []
        for product in devices.values():
            if product.is_camera is True:
                product_properties.append(
                    Metadata.parse(product, {"name": "camera", "label": "Camera"})
                )

        entities = [
            EufySecurityCamera(coordinator, metadata) for metadata in product_properties
        ]
        coordinator.camera_snapshot_refreshers.extend([
            entity.async_refresh_stale_snapshot for entity in entities
        ])
        return entities

    setup_inventory_platform(config_entry, coordinator, async_add_entities, build)

    # register entity level services
    platform = entity_platform.async_get_current_platform()
    platform.async_register_entity_service("generate_image", {}, "_generate_image")
    platform.async_register_entity_service(
        "capture_snapshot", {}, "_capture_snapshot"
    )
    platform.async_register_entity_service(
        "start_p2p_livestream", {}, "_start_livestream"
    )
    platform.async_register_entity_service(
        "stop_p2p_livestream", {}, "_stop_livestream"
    )
    async def start_homebase_pro_live_once(entity: EufySecurityCamera, call: ServiceCall) -> None:
        await _require_admin(hass, call)
        await entity._start_livestream(single_attempt=True)

    platform.async_register_entity_service(
        "start_homebase_pro_live_once", {}, start_homebase_pro_live_once
    )

    async def start_owned_preview(entity: EufySecurityCamera, call: ServiceCall) -> None:
        await _require_admin(hass, call)
        await entity._start_owned_preview(call.context.user_id, call.data["attempt_id"])

    async def stop_owned_preview(entity: EufySecurityCamera, call: ServiceCall) -> None:
        await _require_admin(hass, call)
        await entity._stop_owned_preview(call.context.user_id, call.data["attempt_id"])

    owned_preview = {vol.Required("attempt_id"): vol.Match(r"\A[0-9a-f]{32}\Z")}
    platform.async_register_entity_service("start_owned_preview", owned_preview, start_owned_preview)
    platform.async_register_entity_service("stop_owned_preview", owned_preview, stop_owned_preview)
    platform.async_register_entity_service(
        "start_rtsp_livestream", {}, "_start_rtsp_livestream"
    )
    platform.async_register_entity_service(
        "stop_rtsp_livestream", {}, "_stop_rtsp_livestream"
    )
    platform.async_register_entity_service(
        "ptz", Schema.PTZ_SERVICE_SCHEMA.value, "_async_ptz"
    )
    platform.async_register_entity_service("ptz_up", {}, "_async_ptz_up")
    platform.async_register_entity_service("ptz_down", {}, "_async_ptz_down")
    platform.async_register_entity_service("ptz_left", {}, "_async_ptz_left")
    platform.async_register_entity_service("ptz_right", {}, "_async_ptz_right")
    platform.async_register_entity_service("ptz_360", {}, "_async_ptz_360")
    platform.async_register_entity_service(
        "preset_position",
        Schema.PRESET_POSITION_SERVICE_SCHEMA.value,
        "_async_preset_position",
    )
    platform.async_register_entity_service(
        "save_preset_position",
        Schema.PRESET_POSITION_SERVICE_SCHEMA.value,
        "_async_save_preset_position",
    )
    platform.async_register_entity_service(
        "delete_preset_position",
        Schema.PRESET_POSITION_SERVICE_SCHEMA.value,
        "_async_delete_preset_position",
    )
    platform.async_register_entity_service("calibrate", {}, "_async_calibrate")

    platform.async_register_entity_service(
        "trigger_camera_alarm_with_duration",
        Schema.TRIGGER_ALARM_SERVICE_SCHEMA.value,
        "_async_alarm_trigger",
    )
    platform.async_register_entity_service("reset_alarm", {}, "_async_reset_alarm")
    platform.async_register_entity_service(
        "quick_response",
        Schema.QUICK_RESPONSE_SERVICE_SCHEMA.value,
        "_async_quick_response",
    )
    platform.async_register_entity_service("snooze", Schema.SNOOZE.value, "_snooze")


class EufySecurityCamera(Camera, EufySecurityEntity):
    """Base camera entity for integration"""

    def __init__(
        self, coordinator: EufySecurityDataUpdateCoordinator, metadata: Metadata
    ) -> None:
        Camera.__init__(self)
        EufySecurityEntity.__init__(self, coordinator, metadata)
        # Advertise the playback endpoint for cameras that can supply either a
        # local RTSP source or an explicitly started P2P source. stream_source()
        # remains side-effect free, so merely rendering a dashboard cannot wake a
        # battery camera; the user must start P2P first.
        commands = set(self.product.commands or [])
        self._attr_supported_features = (
            CameraEntityFeature.STREAM
            if (
                (self.product.is_rtsp_enabled and self.product.rtsp_stream_url)
                or {"start_livestream", "stop_livestream"}.issubset(commands)
            )
            else CameraEntityFeature(0)
        )
        self._attr_name = f"{self.product.name}"

        # camera image
        self._last_url = None
        self._last_image = product_snapshot_bytes(self.product)
        self.product.stream_stopped_listener = self._stop_hass_streaming
        self._scheduled_snapshot_lock = asyncio.Lock()
        self.product._stream_retry_admission_lock = self.coordinator._snapshot_session_lock
        self._stream_stop_task: asyncio.Task | None = None
        self._stream_stop_generation = 0
        self._active_proxy_viewers = 0
        self._owned_preview: tuple[tuple[str, str], asyncio.Task] | None = None
        self._owned_preview_stopping: tuple[tuple[str, str], asyncio.Task] | None = None
        self._cancelled_previews: deque[tuple[tuple[str, str], float]] = deque(maxlen=64)
        # ffmpeg entities
        self.ffmpeg = self.coordinator.hass.data[DATA_FFMPEG]

    async def stream_source(self) -> str | None:
        """Return an already-started source without side effects during HA probes."""
        if getattr(self, "_owned_preview", None) and self._current_owned_preview() is not None:
            return None
        if self.product.is_rtsp_enabled and self.product.rtsp_stream_url:
            if self.product.stream_provider != StreamProvider.RTSP:
                self.product.set_stream_provider(StreamProvider.RTSP)
            return self.product.stream_url
        if self.is_streaming is False:
            return None
        # A dashboard or phone can reconnect while the previous viewer is in
        # the short linger window. Reuse that explicitly opened source instead
        # of paying for another Eufy/HomeBase P2P handshake.
        self._cancel_pending_stream_stop()
        return self.product.stream_url

    @callback
    def _cancel_pending_stream_stop(self) -> None:
        """Cancel a delayed stop before a new viewer reuses the source."""
        self._stream_stop_generation += 1
        if self._stream_stop_task is not None:
            self._stream_stop_task.cancel()
            self._stream_stop_task = None

    @callback
    def _schedule_p2p_stream_stop(self) -> None:
        """Release an explicitly opened P2P source after a bounded linger."""
        self._cancel_pending_stream_stop()
        generation = self._stream_stop_generation
        delay = max(0, min(30, int(self.coordinator.config.stream_linger_seconds)))
        self._stream_stop_task = self.hass.async_create_background_task(
            self._async_stop_p2p_after_linger(generation, delay),
            f"baiamonte_eufy_stream_linger_{self.entity_id or self.product.model}",
        )

    async def _async_stop_p2p_after_linger(
        self, generation: int, delay: int
    ) -> None:
        """Stop one P2P source unless another viewer claimed it."""
        try:
            if delay:
                await asyncio.sleep(delay)
            if generation != self._stream_stop_generation:
                return
            if (
                self.product.stream_provider != StreamProvider.P2P
                or not self.is_streaming
            ):
                return
            try:
                async with asyncio.timeout(8):
                    await self.product.stop_livestream()
            except (
                asyncio.TimeoutError,
                FailedCommandException,
                WebSocketConnectionException,
            ):
                self.product.stream_status = StreamStatus.IDLE
                await self._stop_hass_streaming()
                _LOGGER.warning(
                    "Camera proxy cleanup was not acknowledged; source released locally"
                )
        except asyncio.CancelledError:
            return
        finally:
            if generation == self._stream_stop_generation:
                self._stream_stop_task = None

    async def handle_async_mjpeg_stream(self, request):
        """Proxy one bounded live session and always release its Eufy source."""
        owner = self._current_owned_preview() if getattr(self, "_owned_preview", None) else None
        if owner is not None and request.query.get("attempt_id") != owner[0][1]:
            raise ServiceValidationError("Camera preview is already reserved")
        if owner is not None and (self._is_direct_live_on_pro() or self._is_c31_on_pro()):
            return await self._async_direct_preview(request, owner)
        stream_source = await self.stream_source()
        if stream_source is None:
            if request.query.get("live_only") == "1":
                raise HTTPServiceUnavailable(text="No active video source")
            return await super().handle_async_mjpeg_stream(request)
        stream = None
        relay_task = self.product.stream_future
        self._active_proxy_viewers += 1
        try:
            if not await self.product.wait_for_live_relay():
                raise ServiceValidationError("Camera video relay did not become ready")
            stream = CameraMjpeg(self.ffmpeg.binary)
            async with asyncio.timeout(STREAM_TIMEOUT_SECONDS):
                await stream.open_camera(stream_source)
            return await async_aiohttp_proxy_stream(
                self.hass,
                request,
                await stream.get_reader(),
                self.ffmpeg.ffmpeg_stream_content_type,
            )
        except asyncio.TimeoutError as exc:
            raise ServiceValidationError(
                f"{self.product.model} opened P2P but delivered no playable media"
            ) from exc
        finally:
            if stream is not None:
                await stream.close()
            self._active_proxy_viewers = max(0, self._active_proxy_viewers - 1)
            if (
                owner is None
                and self.product.stream_provider == StreamProvider.P2P
                and self.is_streaming
                and self.product.stream_future is relay_task
                and self._active_proxy_viewers == 0
            ):
                self._schedule_p2p_stream_stop()

    async def _async_direct_preview(self, request, owner):
        """Render an existing owner-bound HomeBase Pro preview through the authenticated proxy."""
        user_id, attempt = owner[0]
        source = self.product.owned_preview_input(attempt)
        if source is None or source.closed or self._active_proxy_viewers or not self.is_streaming:
            raise HTTPServiceUnavailable(text="No active direct preview")
        self._active_proxy_viewers += 1
        response = StreamResponse(headers={
            "Content-Type": f"multipart/x-mixed-replace; boundary={BOUNDARY}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        })
        try:
            async with asyncio.timeout(15) as startup:
                async with open_owned_mjpeg(self.ffmpeg.binary, source) as reader:
                    delimiter = f"--{BOUNDARY}\r\n".encode()
                    first = await reader.readexactly(len(delimiter))
                    if first != delimiter or self._current_owned_preview() is not owner:
                        raise HTTPServiceUnavailable(text="Direct preview encoder returned no video")
                    await response.prepare(request)
                    await response.write(first)
                    startup.reschedule(None)
                    async with asyncio.timeout(90):
                        while self._current_owned_preview() is owner and not source.closed:
                            chunk = await asyncio.wait_for(reader.read(OUTPUT_CHUNK_BYTES), 10)
                            if not chunk:
                                break
                            await response.write(chunk)
        except (TimeoutError, asyncio.IncompleteReadError, OSError, ValueError):
            if not response.prepared:
                raise HTTPServiceUnavailable(text="Direct preview encoder returned no video") from None
        finally:
            try:
                with contextlib.suppress(FailedCommandException, WebSocketConnectionException, TimeoutError):
                    await self._stop_owned_preview(user_id, attempt)
            finally:
                self._active_proxy_viewers -= 1
        return response

    async def async_create_stream(self):
        """Create HA playback only for a source the user already started."""
        if (
            self.coordinator.config.no_stream_in_hass is True
            and not (self.product.is_rtsp_enabled and self.product.rtsp_stream_url)
        ):
            return None
        if (
            self.is_streaming is False
            and not (self.product.is_rtsp_enabled and self.product.rtsp_stream_url)
        ):
            return None
        return await super().async_create_stream()

    async def _stop_hass_streaming(self):
        if self.stream is not None:
            await self.stream.stop()
            self.stream = None

    @property
    def is_streaming(self) -> bool:
        """Return true if the device is recording."""
        return self.product.stream_status == StreamStatus.STREAMING

    @property
    def available(self) -> bool:
        return self.coordinator.available

    def _require_command(self, command: str) -> None:
        if command not in self.product.commands:
            raise ServiceValidationError(
                f"{self.product.model} does not advertise the {command} capability"
            )

    @property
    def extra_state_attributes(self):
        """Expose privacy-safe capabilities for capability-driven dashboards.

        Serial numbers, stream URLs and raw bridge payloads deliberately stay out of
        the state attributes.  Consumers can use these booleans to avoid presenting
        controls that the connected camera does not advertise.
        """
        commands = set(self.product.commands or [])
        station_serial = self.product.properties.get("stationSerialNumber")
        native_rtsp_ready = (
            self.product.model == "T8423"
            and station_serial in (None, "", self.product.serial_no)
            and self.product.is_rtsp_enabled is True
            and bool(self.product.rtsp_stream_url)
        )
        snapshot_updated_at = self.product.image_last_updated
        snapshot_source = getattr(self.product, "snapshot_source", None)
        snapshot = product_snapshot_bytes(self.product, self._last_image)
        return {
            **super().extra_state_attributes,
            "model": self.product.model,
            "station_model": getattr(self.coordinator.stations.get(
                self.product.properties.get("stationSerialNumber")), "model", None),
            "connected": bool(self.product.properties.get("connected", True)),
            "bridge_available": self.coordinator.available,
            "inventory_present": self.product.properties.get("connected"),
            "camera_reachability": camera_reachability(self.product, self.is_streaming),
            "camera_last_activity_at": (
                self.product.last_detection_at.isoformat()
                if getattr(self.product, "last_detection_at", None) is not None else None
            ),
            "snapshot_time_basis": (
                "unknown" if not snapshot_updated_at else
                "received" if "push_event" in str(snapshot_source) else
                "capture" if "live_capture" in str(snapshot_source) else "event_record"
            ),
            "native_rtsp_live_ready": native_rtsp_ready,
            "owned_live_preview": self._supports_owned_preview(),
            "snapshot_available": snapshot is not None,
            "snapshot_refresh_managed": bool(getattr(self.coordinator, "snapshot_refresh_managed", False)),
            "snapshot_refresh_needed": snapshot_needs_recovery(
                snapshot, snapshot_updated_at, datetime.now(timezone.utc),
                source=snapshot_source,
            ),
            "snapshot_updated_at": (
                snapshot_updated_at.isoformat() if snapshot_updated_at else None
            ),
            "snapshot_source": snapshot_source,
            "capabilities": {
                "streaming": bool(
                    {"start_livestream", "stop_livestream"} & commands
                ),
                "rtsp": native_rtsp_ready or bool(
                    {"start_rtsp_livestream", "stop_rtsp_livestream"} & commands
                ),
                "ptz": "pan_and_tilt" in commands,
                "rotate_360": "pan_and_tilt" in commands,
                "presets": "preset_position" in commands,
                "save_presets": "save_preset_position" in commands,
                "delete_presets": "delete_preset_position" in commands,
                "calibrate": "calibrate" in commands,
                "quick_response": "quick_response" in commands,
                "alarm": bool(
                    {"trigger_alarm", "trigger_camera_alarm", "reset_alarm"} & commands
                ),
            },
            "stream_debug": self.product.stream_debug,
        }

    async def async_camera_image(
        self, width: int | None = None, height: int | None = None
    ) -> bytes | None:
        """Return only the latest cached Eufy event frame.

        Camera cards and dashboards poll this method automatically.  They must never
        turn on a camera or create a P2P session; live video is an explicit user
        action handled by the livestream services.
        """
        snapshot = product_snapshot_bytes(self.product, self._last_image)
        if snapshot is not None:
            self._last_image = snapshot
        if self._last_image is None:
            return None
        # Fresh decoded stream frames are the recognition/evidence source.
        # Thumbnail presentation adjustments must not rewrite these pixels.
        if "live_capture" in str(getattr(self.product, "snapshot_source", "")):
            return self._last_image
        return await self.hass.async_add_executor_job(
            enhance_dashboard_snapshot, self._last_image
        )

    @callback
    def _handle_product_update(self) -> None:
        """Keep the affected camera's verified frame and token current."""
        snapshot = product_snapshot_bytes(self.product, self._last_image)
        if snapshot is not None and snapshot != self._last_image:
            self._last_image = snapshot
            # The camera proxy URL is tokenized. Rotate it as soon as the frame
            # changes so iOS/Android dashboards do not retain an earlier 404.
            self.async_update_token()
        super()._handle_product_update()

    async def async_refresh_stale_snapshot(self, *, force: bool = False, upgrade_cover: bool = False) -> bool:
        """Capture one bounded frame when requested or every source is stale."""
        if getattr(self.product, "retired", False):
            return False
        if not force and (self.product.properties.get("enabled") is False
                          or not background_capture_has_power(self.product.properties, getattr(self.product, "metadata", None))):
            return False
        updated_at = self.product.image_last_updated
        if not force and isinstance(updated_at, datetime):
            updated_at = updated_at.replace(tzinfo=timezone.utc) if updated_at.tzinfo is None else updated_at
            age = datetime.now(timezone.utc) - updated_at
            source = getattr(self.product, "snapshot_source", None)
            frame = product_snapshot_bytes(self.product, getattr(self, "_last_image", None))
            interval = snapshot_capture_interval(self.product.properties, getattr(self.product, "metadata", None))
            if (-timedelta(minutes=5) <= age < interval
                    and snapshot_source_has_capture_time(source) and is_valid_snapshot(frame)
                    and not (upgrade_cover and snapshot_is_small_motion_cover(frame, source))):
                return False
        station = getattr(self.coordinator, "stations", {}).get(
            self.product.properties.get("stationSerialNumber")
        )
        if station is not None and str(station.model).upper().startswith("T9000"):
            return await self._capture_pro_snapshot(station, force=force)
        if not {
            "start_livestream",
            "stop_livestream",
        }.issubset(set(self.product.commands or [])):
            return False

        async with self._scheduled_snapshot_lock:
            if not force and (self.product.stream_status != StreamStatus.IDLE
                              or not background_capture_has_power(self.product.properties, getattr(self.product, "metadata", None))):
                return False
            started = False
            owns_stream = not self.is_streaming
            captured_at = None
            raw_capture = None
            direct_codec = None
            direct_task = None
            begin_capture = getattr(self.product, "begin_snapshot_capture", None)
            if callable(begin_capture):
                raw_capture = begin_capture()
            try:
                # A user-opened stream can supply the explicit still without a
                # second P2P command. If the bridge instead retained a stale
                # PREPARING session, release it and retry once inside the same
                # bounded action. This prevents "already running" from leaving
                # a camera permanently unable to establish its first cache.
                if not self.is_streaming:
                    for attempt in range(2):
                        try:
                            async with asyncio.timeout(STREAM_START_TIMEOUT_SECONDS):
                                started = await self.product.start_livestream()
                        except (
                            asyncio.TimeoutError,
                            FailedCommandException,
                            WebSocketConnectionException,
                        ):
                            started = False
                        if started:
                            break
                        if self.product.stream_status != StreamStatus.IDLE:
                            try:
                                async with asyncio.timeout(8):
                                    await self.product.stop_livestream()
                            except (
                                asyncio.TimeoutError,
                                FailedCommandException,
                                WebSocketConnectionException,
                            ):
                                pass
                            self.product.stream_status = StreamStatus.IDLE
                            await self._stop_hass_streaming()
                        if attempt == 0:
                            await asyncio.sleep(0.75)
                    if not started:
                        return False

                frame = None
                deadline = asyncio.get_running_loop().time() + STREAM_TIMEOUT_SECONDS
                if raw_capture is not None:
                    # Keep the native decoder listening for the whole bounded
                    # window while the relay fallback probes independently.
                    direct_task = asyncio.create_task(raw_capture.image(timeout=STREAM_TIMEOUT_SECONDS))
                while frame is None and asyncio.get_running_loop().time() < deadline:
                    if direct_task is not None:
                        done, _ = await asyncio.wait(
                            {direct_task}, timeout=min(0.25, max(0.01, deadline - asyncio.get_running_loop().time())))
                        if done:
                            candidate = direct_task.result()
                            direct_task = None
                            if is_valid_snapshot(candidate):
                                frame = candidate
                                direct_codec = getattr(raw_capture, "codec", "hevc")
                                break
                    if self.is_streaming:
                        with contextlib.suppress(asyncio.TimeoutError):
                            candidate = await asyncio.wait_for(
                                ffmpeg.async_get_image(
                                    self.hass,
                                    await self.stream_source(),
                                ),
                                timeout=min(4, max(0.01, deadline - asyncio.get_running_loop().time())),
                            )
                            # A relay can acknowledge a stream before its first
                            # decodable keyframe. Empty/invalid output is a pending
                            # frame, not the end of this bounded capture attempt.
                            if is_valid_snapshot(candidate):
                                frame = candidate
                    if frame is None:
                        await asyncio.sleep(0.5)
                # A relay probe can consume the rest of the window while the
                # native decoder completes. Prefer that verified original frame.
                if direct_task is not None and direct_task.done() and not direct_task.cancelled():
                    candidate = direct_task.result()
                    direct_task = None
                    if is_valid_snapshot(candidate):
                        frame = candidate
                        direct_codec = getattr(raw_capture, "codec", "hevc")
                if not is_valid_snapshot(frame):
                    codec = getattr(raw_capture, "codec", None) or "unknown"
                    count = getattr(raw_capture, "_input_bytes", 0)
                    self.product.stream_debug = f"error - no decodable snapshot (codec={codec}, input_bytes={count}, packets={getattr(raw_capture, '_packets_seen', 0)}, decode_errors={getattr(raw_capture, '_decode_errors', 0)})"
                    return False
                captured_at = datetime.now(timezone.utc)
            except (
                asyncio.TimeoutError,
                FailedCommandException,
                WebSocketConnectionException,
            ):
                return False
            finally:
                if direct_task is not None:
                    direct_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await direct_task
                if raw_capture is not None:
                    self.product.end_snapshot_capture(raw_capture)
                # A timed-out start may still have reached the bridge. Always
                # retire a capture-owned session, including failed/cancelled starts.
                # A stream borrowed from a user remains theirs to close.
                if owns_stream:
                    try:
                        async with asyncio.timeout(8):
                            await self.product.stop_livestream()
                    except (
                        asyncio.TimeoutError,
                        FailedCommandException,
                        WebSocketConnectionException,
                    ):
                        self.product.stream_status = StreamStatus.IDLE
                        await self._stop_hass_streaming()

            # Cleanup can replay an older bridge picture. Commit afterwards.
            return await self._commit_snapshot_capture(
                frame, captured_at, ("explicit_live_capture:" if force else "scheduled_live_capture:")
                + ("hevc_direct" if direct_codec == "hevc" else "h264_direct")
                if direct_codec else ("explicit_live_capture" if force else "scheduled_live_capture")
            )

    async def _capture_pro_snapshot(self, station, *, force: bool = True) -> bool:
        """Use the Pro's RTC still path instead of an unreachable attached P2P start."""
        if self._scheduled_snapshot_lock.locked() or self.coordinator._pro_evidence_lock.locked():
            return False
        async with self._scheduled_snapshot_lock, self.coordinator._pro_evidence_lock:
            if not force and not background_capture_has_power(self.product.properties, getattr(self.product, "metadata", None)):
                return False
            if any(
                device.properties.get("stationSerialNumber") == station.serial_no
                and getattr(device, "stream_status", StreamStatus.IDLE) != StreamStatus.IDLE
                for device in self.coordinator.devices.values()
            ):
                return False
            try:
                result = await self.coordinator._api.capture_live_snapshot(
                    station.serial_no, self.product.serial_no
                )
                encoded = result.get("data")
                if not isinstance(encoded, str) or len(encoded) > 2_796_204:
                    return False
                frame = base64.b64decode(encoded, validate=True)
                captured_at = datetime.fromisoformat(result["capturedAt"].replace("Z", "+00:00"))
                if (captured_at.tzinfo is None or not is_valid_snapshot(frame)
                        or not timedelta(seconds=-5) <= datetime.now(timezone.utc) - captured_at < timedelta(minutes=2)):
                    return False
            except (ValueError, KeyError, TypeError, asyncio.TimeoutError,
                    FailedCommandException, WebSocketConnectionException):
                return False
            return await self._commit_snapshot_capture(
                frame, captured_at, ("explicit_live_capture:" if force else "scheduled_live_capture:") + "homebase_pro_rtc"
            )

    async def _commit_snapshot_capture(self, frame: bytes, captured_at: datetime, source: str) -> bool:
        """Publish only a confirmed durable capture; roll back a failed/cancelled write."""
        had_picture = "picture" in self.product.properties
        previous_picture = self.product.properties.get("picture")
        previous_time = self.product.image_last_updated
        previous_source = getattr(self.product, "snapshot_source", None)
        previous_image = self._last_image
        candidate = {"data": frame, "type": {"mime": "image/jpeg"}}

        def rollback() -> None:
            # A newer push can arrive during disk IO. Never replace its pixels/time.
            if (self.product.properties.get("picture") is candidate
                    and self.product.image_last_updated == captured_at
                    and self.product.snapshot_source == source):
                if had_picture:
                    self.product.properties["picture"] = previous_picture
                else:
                    self.product.properties.pop("picture", None)
                self.product.image_last_updated = previous_time
                self.product.snapshot_source = previous_source
                self._last_image = previous_image
                # A timed-out writer is shielded and may finish later. Its next
                # coalesced pass must restore the retained record too.
                with contextlib.suppress(RuntimeError):
                    self.coordinator._schedule_snapshot_cache_write()

        self._last_image = frame
        self.product.properties["picture"] = candidate
        self.product.image_last_updated = captured_at
        self.product.snapshot_source = source
        try:
            if not await self.coordinator.async_persist_snapshot_capture(self.product):
                rollback()
                return False
        except BaseException:
            rollback()
            raise
        if source.startswith("scheduled_live_capture"):
            width, height = snapshot_dimensions(frame)
            quality = "unknown"
            if width and height:
                quality = "HD" if max(width, height) >= 1280 and min(width, height) >= 720 else "SD"
            _LOGGER.info("Scheduled Eufy still saved: width=%s height=%s quality=%s", width, height, quality)
        self.product.notify_state_update()
        self.async_update_token()
        self.async_write_ha_state()
        return True

    async def _retire_failed_stream_start(self, *, rtsp: bool = False) -> None:
        """Retire this failed start and leave no permanent PREPARING state."""
        try:
            async with asyncio.timeout(8):
                if self.product.stream_status != StreamStatus.IDLE:
                    if rtsp:
                        await self.product.stop_rtsp_livestream()
                    else:
                        await self.product.stop_livestream()
        except Exception as exc:
            _LOGGER.warning("Failed stream-start cleanup deferred: %s", type(exc).__name__)
        finally:
            self.product.stream_status = StreamStatus.IDLE
            await self._stop_hass_streaming()
            self.async_write_ha_state()

    def _is_c31_on_pro(self) -> bool:
        if getattr(self.product, "model", None) != "T817L":
            return False
        station = self.coordinator.stations.get(self.product.properties.get("stationSerialNumber"))
        return station is not None and str(station.model).upper().startswith("T9000")

    def _is_direct_live_on_pro(self) -> bool:
        if getattr(self.product, "model", None) not in {"T8173", "T8417", "T8419"}:
            return False
        station = self.coordinator.stations.get(self.product.properties.get("stationSerialNumber"))
        return station is not None and str(station.model).upper() == "T9000"

    def _is_owned_east_360(self) -> bool:
        """Limit standalone owned previews to the verified East 360 station."""
        return (
            getattr(self, "entity_id", None) == "camera.east_360"
            and self.product.model == "T8423"
            and self.product.properties.get("stationSerialNumber") == self.product.serial_no
        )

    def _supports_owned_preview(self) -> bool:
        return self._is_owned_east_360() or self._is_direct_live_on_pro() or (
            self._is_c31_on_pro() and self.product.api.queued_c31_livestream
        )

    def _current_owned_preview(self):
        owner = self._owned_preview
        if (owner and self._owned_preview_stopping is not owner
                and owner[1].done() and self.product.stream_status == StreamStatus.IDLE):
            self._owned_preview = None
            return None
        return owner

    async def _start_owned_preview(self, user_id: str, attempt_id: str) -> None:
        if not self._supports_owned_preview():
            raise ServiceValidationError("Owned preview is unavailable for this camera")
        identity = (user_id, attempt_id)
        now = asyncio.get_running_loop().time()
        if any(key == identity and expires > now for key, expires in self._cancelled_previews):
            raise ServiceValidationError("Camera preview request was cancelled")
        if (self._current_owned_preview() is not None or self.product.stream_status != StreamStatus.IDLE
                or self._active_proxy_viewers):
            raise ServiceValidationError("Camera is busy; try live view again shortly")
        task = asyncio.current_task()
        assert task is not None
        owner = (identity, task)
        self._owned_preview = owner
        try:
            await self._start_livestream(attempt_id=attempt_id)
        except BaseException:
            if self._owned_preview is owner:
                self._owned_preview = None
            raise

    async def _stop_owned_preview(self, user_id: str, attempt_id: str) -> None:
        if not self._supports_owned_preview():
            return
        identity = (user_id, attempt_id)
        expires = asyncio.get_running_loop().time() + _OWNED_PREVIEW_CANCEL_WINDOW_SECONDS
        self._cancelled_previews.append((identity, expires))
        owner = self._current_owned_preview()
        if owner is None:
            _LOGGER.info("Owned C31 preview cancellation recorded before admission")
            return
        if owner[0] != identity or self._owned_preview_stopping is owner:
            return
        self._owned_preview_stopping = owner
        try:
            if not owner[1].done():
                owner[1].cancel()
                await asyncio.gather(owner[1], return_exceptions=True)
                _LOGGER.info("Owned C31 preview start cancelled")
                return
            if (self.product._p2p_start_attempt == attempt_id
                    or getattr(self.product, "_direct_preview_attempt", None) == attempt_id):
                self._cancel_pending_stream_stop()
                try:
                    async with asyncio.timeout(8):
                        await self.product.stop_livestream()
                finally:
                    await self._stop_hass_streaming()
                    self.async_write_ha_state()
        finally:
            self._owned_preview_stopping = None
            if self._owned_preview is owner:
                self._owned_preview = None

    async def _start_livestream(
        self, *, attempt_id: str | None = None, single_attempt: bool = False
    ) -> None:
        """Start a user source independently of scheduled capture ownership."""
        owner = self._current_owned_preview() if getattr(self, "_owned_preview", None) else None
        if owner is not None and owner[0][1] != attempt_id:
            raise ServiceValidationError("Camera preview is already reserved")
        station = None
        station_serial = None
        if getattr(self.product, "model", None) == "T817L":
            station_serial = self.product.properties.get("stationSerialNumber")
            station = self.coordinator.stations.get(station_serial)
        bounded = station is not None and str(station.model).upper().startswith("T9000")
        if not bounded:
            self._cancel_pending_stream_stop()

        loop = asyncio.get_running_loop()
        deadline = loop.time() + _C31_LIVE_ADMISSION_SECONDS if bounded else None
        admission = asyncio.timeout_at(deadline)
        admitted = not bounded
        inventory_lock = self.coordinator._snapshot_session_lock

        def unrelated_scheduled_capture() -> bool:
            active_station = getattr(self.coordinator, "_scheduled_snapshot_station", None)
            return bool(active_station and station_serial and active_station != station_serial)

        # An owned Pro preview can share the integration with a scheduled
        # capture on a different hub. The station and device still arbitrate
        # their own media.
        bypass_inventory = bounded and owner is not None and unrelated_scheduled_capture()
        inventory_admission = contextlib.nullcontext() if bypass_inventory else inventory_lock
        stage = "inventory"

        def on_admitted() -> None:
            nonlocal admitted
            # A ready lock does not yield to an already-due timeout callback.
            if deadline is not None and loop.time() >= deadline:
                raise TimeoutError
            if bypass_inventory and inventory_lock.locked() and not unrelated_scheduled_capture():
                raise TimeoutError
            admission.reschedule(None)
            self._cancel_pending_stream_stop()
            admitted = True

        try:
            async with admission, contextlib.AsyncExitStack() as locks:
                await locks.enter_async_context(inventory_admission)
                stage = "device"
                await locks.enter_async_context(self._scheduled_snapshot_lock)
                stage = "product"
                if single_attempt:
                    parent_serial = self.product.properties.get("stationSerialNumber")
                    parent = self.coordinator.stations.get(parent_serial)
                    if (
                        self.product.model != "T8417"
                        or not isinstance(parent_serial, str)
                        or not parent_serial.startswith("T9000")
                        or str(getattr(parent, "model", "")).upper() != "T9000"
                        or not self.coordinator.available
                    ):
                        raise ServiceValidationError("A connected T8417 bound to HomeBase Pro is required")
                    if self.product.stream_status != StreamStatus.IDLE:
                        raise ServiceValidationError("Camera must be idle for a single-attempt livestream")
                if self.is_streaming:
                    if bounded:
                        on_admitted()
                    self.async_write_ha_state()
                    return
                started = False
                try:
                    if bounded:
                        if attempt_id is None:
                            started = await self.product.start_livestream(on_admitted=on_admitted)
                        else:
                            started = await self.product.start_livestream(on_admitted=on_admitted, attempt_id=attempt_id)
                    elif attempt_id is not None and (
                        self._is_direct_live_on_pro()
                        or (self.product.model == "T8423" and self._is_owned_east_360())
                    ):
                        started = await self.product.start_livestream(direct_attempt=attempt_id)
                    elif single_attempt:
                        started = await self.product.start_livestream(single_attempt=True)
                        if started:
                            started = await self.product.wait_for_live_relay()
                    else:
                        started = await self.product.start_livestream()
                    if not started:
                        raise ServiceValidationError(
                            f"{self.product.model} opened P2P but delivered no media"
                        )
                finally:
                    if admitted and not started:
                        await self._retire_failed_stream_start()
                self.async_write_ha_state()
        except TimeoutError as exc:
            if admitted:
                raise
            if owner is not None:
                _LOGGER.info("Owned C31 preview admission expired at %s", stage)
            raise ServiceValidationError("Camera is busy; try live view again shortly") from exc

    async def _stop_livestream(self) -> None:
        """stop byte based livestream on camera"""
        self._cancel_pending_stream_stop()
        await self._stop_hass_streaming()
        await self.product.stop_livestream()
        self.async_write_ha_state()

    async def async_will_remove_from_hass(self) -> None:
        """Release any warm P2P source when the entity unloads."""
        self._cancel_pending_stream_stop()
        if (
            self.product.stream_provider == StreamProvider.P2P
            and self.is_streaming
        ):
            with contextlib.suppress(
                asyncio.TimeoutError,
                FailedCommandException,
                WebSocketConnectionException,
            ):
                async with asyncio.timeout(8):
                    await self.product.stop_livestream()
        await super().async_will_remove_from_hass()

    async def _start_rtsp_livestream(self) -> None:
        """Start RTSP under the same ownership boundary as scheduled stills."""
        async with self.coordinator._snapshot_session_lock, self._scheduled_snapshot_lock:
            if self.is_streaming and self.product.stream_provider == StreamProvider.RTSP:
                self.async_write_ha_state()
                return
            started = False
            try:
                started = await self.product.start_rtsp_livestream()
                if not started:
                    raise ServiceValidationError(
                        f"{self.product.model} did not deliver an RTSP stream"
                    )
            finally:
                if not started:
                    await self._retire_failed_stream_start(rtsp=True)
            self.async_write_ha_state()

    async def _stop_rtsp_livestream(self) -> None:
        """stop rtsp based livestream on camera"""
        await self._stop_hass_streaming()
        await self.product.stop_rtsp_livestream()
        self.async_write_ha_state()

    async def _async_alarm_trigger(self, duration: int = 10):
        """trigger alarm for a duration on camera"""
        await self.product.trigger_alarm(duration)

    async def _async_reset_alarm(self) -> None:
        """reset ongoing alarm"""
        await self.product.reset_alarm()

    async def async_turn_on(self) -> None:
        """Turn off camera."""
        if self.product.stream_provider == StreamProvider.RTSP:
            await self._start_rtsp_livestream()
        else:
            await self._start_livestream()

    async def async_turn_off(self) -> None:
        """Turn off camera."""
        if self.product.stream_provider == StreamProvider.RTSP:
            await self._stop_rtsp_livestream()
        else:
            await self._stop_livestream()

    async def _async_ptz(self, direction: str) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz(direction)

    async def _async_ptz_up(self) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz_up()

    async def _async_ptz_down(self) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz_down()

    async def _async_ptz_left(self) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz_left()

    async def _async_ptz_right(self) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz_right()

    async def _async_ptz_360(self) -> None:
        self._require_command("pan_and_tilt")
        await self.product.ptz_360()

    async def _async_preset_position(self, position: int) -> None:
        self._require_command("preset_position")
        await self.product.preset_position(position)

    async def _async_save_preset_position(self, position: int) -> None:
        self._require_command("save_preset_position")
        await self.product.save_preset_position(position)

    async def _async_delete_preset_position(self, position: int) -> None:
        self._require_command("delete_preset_position")
        await self.product.delete_preset_position(position)

    async def _async_calibrate(self) -> None:
        self._require_command("calibrate")
        await self.product.calibrate()

    async def _generate_image(self) -> None:
        await self.async_camera_image()

    async def _capture_snapshot(self) -> None:
        """Capture and persist one frame after an explicit user action."""
        if await self.async_refresh_stale_snapshot(force=True):
            return
        raise ServiceValidationError(
            f"{self.product.name} did not deliver a snapshot; "
            "its prior image was preserved"
        )

    async def _async_quick_response(self, voice_id: int) -> None:
        await self.product.quick_response(voice_id)

    async def _snooze(
        self,
        snooze_time: int,
        snooze_chime: bool,
        snooze_motion: bool,
        snooze_homebase: bool,
    ) -> None:
        await self.product.snooze(
            snooze_time, snooze_chime, snooze_motion, snooze_homebase
        )
