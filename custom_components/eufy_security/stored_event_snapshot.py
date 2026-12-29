"""Recover a newly saved HomeBase event cover and track passive camera activity."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

import aiohttp

from .evidence import event_in_window
from .eufy_security_api.camera import StreamStatus
from .eufy_security_api.exceptions import FailedCommandException, WebSocketConnectionException
from .snapshot import evidence_identity, product_snapshot_bytes, snapshot_source_has_capture_time

_LOGGER = logging.getLogger(__name__)
_ACTIVITY_WINDOW = timedelta(minutes=30)
_THUMBNAIL_READ_DELAYS = (2, 18)
_STATION_COOLDOWN_SECONDS = 45
_PENDING_LIMIT = 16
_PENDING_MAX_AGE = timedelta(minutes=3)


def camera_reachability(camera, streaming: bool) -> str:
    """Describe observed camera activity separately from cached image age."""
    if streaming:
        return "active_stream"
    if (
        camera.properties.get("connected") is False
        and getattr(camera, "connection_reason", None) != "idle-sleep"
    ):
        return "connection_reported_down"
    last_activity = getattr(camera, "last_detection_at", None)
    if last_activity is not None and timedelta(0) <= datetime.now(timezone.utc) - last_activity <= _ACTIVITY_WINDOW:
        return "recent_activity"
    return "unknown"


class SavedEventSnapshotRefresh:
    """Run at most one targeted stored-image job at a time per integration."""

    def __init__(self, coordinator) -> None:
        self._coordinator = coordinator
        self._task: asyncio.Task | None = None
        self._pending: dict[str, tuple] = {}
        self._last_station: dict[str, float] = {}

    def detected(self, camera) -> None:
        """Record an observed detection and admit a supported HomeBase read."""
        camera.last_detection_at = datetime.now(timezone.utc)
        coordinator = self._coordinator
        station = coordinator.stations.get(camera.properties.get("stationSerialNumber"))
        if (
            station is None
            or station.serial_no == camera.serial_no
            or station.model not in {"T8030", "T9000"}
            or camera.properties.get("guestSavedImage") is True
            or not coordinator.available
        ):
            return
        self._pending.pop(camera.serial_no, None)
        if len(self._pending) >= _PENDING_LIMIT:
            self._pending.pop(next(iter(self._pending)))
        self._pending[camera.serial_no] = (camera, station, camera.last_detection_at)
        if self._task is None or self._task.done():
            self._task = coordinator.hass.async_create_background_task(
                self._drain(), "eufy_saved_event_snapshot",
            )

    async def _drain(self) -> None:
        clock = self._coordinator.hass.loop.time
        while self._pending:
            serial = min(self._pending, key=lambda key: self._last_station.get(
                self._pending[key][1].serial_no, float("-inf"),
            ))
            camera, station, detected_at = self._pending[serial]
            now = clock()
            if datetime.now(timezone.utc) - detected_at > _PENDING_MAX_AGE:
                self._pending.pop(serial)
                continue
            cooldown = _STATION_COOLDOWN_SECONDS - (now - self._last_station.get(
                station.serial_no, float("-inf"),
            ))
            if cooldown > 0:
                await asyncio.sleep(min(cooldown, 2))
                continue
            self._pending.pop(serial)
            self._last_station = {
                key: observed for key, observed in self._last_station.items()
                if now - observed < _STATION_COOLDOWN_SECONDS
            }
            self._last_station[station.serial_no] = now
            await self._refresh(camera, station, detected_at)

    async def close(self) -> None:
        self._coordinator._api.camera_detection_listener = None
        self._pending.clear()
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def _refresh(self, camera, station, detected_at: datetime) -> None:
        coordinator = self._coordinator
        for delay in _THUMBNAIL_READ_DELAYS:
            await asyncio.sleep(delay)
            lock = coordinator._snapshot_refresh_lock
            if not self._can_read(camera, station):
                continue
            try:
                async with asyncio.timeout(85), lock:
                    if datetime.now(timezone.utc) - detected_at > _PENDING_MAX_AGE:
                        return
                    if self._can_read(camera, station) and await self._read_thumbnail(camera, station, detected_at):
                        return
            except (ValueError, RuntimeError, TimeoutError, FailedCommandException,
                    WebSocketConnectionException, aiohttp.ClientError):
                _LOGGER.debug("Saved HomeBase event thumbnail is unavailable")

    def _can_read(self, camera, station) -> bool:
        coordinator = self._coordinator
        serial = station.serial_no
        return (
            coordinator.available
            and coordinator.devices.get(camera.serial_no) is camera
            and coordinator.stations.get(serial) is station
            and camera.properties.get("stationSerialNumber") == serial
            and not camera.retired
            and not station.retired
            and not any(
                device.properties.get("stationSerialNumber") == serial
                and getattr(device, "stream_status", StreamStatus.IDLE) != StreamStatus.IDLE
                for device in coordinator.devices.values()
            )
        )

    async def _read_thumbnail(self, camera, station, detected_at: datetime) -> bool:
        coordinator = self._coordinator
        if self._has_image_at(camera, detected_at):
            return True
        result = await coordinator.search_evidence(
            source="local", days=1, max_results=40, homebase_only=True,
            station_serial=station.serial_no, device_serial=camera.serial_no,
        )
        earliest = detected_at - timedelta(seconds=15)
        now = datetime.now(timezone.utc)
        channel = coordinator._device_channel(camera)
        matches = []
        for event in result.get("events", []):
            if (
                not event.get("has_thumbnail")
                or not event_in_window(event.get("start"), earliest, now)
                or not event_in_window(event.get("end"), earliest, now)
            ):
                continue
            event_id = event["event_id"]
            retained = coordinator._evidence_records.get(event_id, {})
            if not self._matches_camera(retained, camera.serial_no, station.serial_no, channel):
                continue
            captured_at = datetime.fromisoformat(event["start"])
            ended_at = datetime.fromisoformat(event["end"])
            if captured_at.tzinfo is not None and ended_at.tzinfo is not None and captured_at <= ended_at:
                matches.append((captured_at, event_id, event["source"]))
        if not matches:
            return False

        captured_at, event_id, source = max(matches)
        if self._has_image_at(camera, captured_at):
            return True
        if not self._can_read(camera, station):
            return False
        content, mime = await coordinator.evidence_thumbnail(event_id)
        if not self._can_read(camera, station) or not coordinator._valid_snapshot(content):
            return False
        if not self._has_image_at(camera, captured_at):
            camera.properties["picture"] = {"data": content, "type": {"mime": mime}}
            camera.image_last_updated = captured_at
            camera.snapshot_source = source
            coordinator._last_snapshot_event_ids[camera.serial_no] = event_id
            camera.notify_state_update()
            coordinator._schedule_snapshot_cache_write()
        return True

    @staticmethod
    def _matches_camera(retained: dict, serial: str, station: str, channel: int | None) -> bool:
        camera_id, station_id, _ = evidence_identity(retained)
        if camera_id != serial or station_id != station:
            return False
        record = retained.get("record")
        if not isinstance(record, dict):
            return False
        latest = record.get("latest_update")
        for row in (record, record.get("history"), latest, latest.get("event") if isinstance(latest, dict) else None):
            camera_id, station_id, row_channel = evidence_identity(row)
            if camera_id not in (None, serial) or station_id not in (None, station):
                return False
            if channel is not None and row_channel not in (None, channel):
                return False
        return True

    @staticmethod
    def _has_image_at(camera, minimum: datetime) -> bool:
        captured = camera.image_last_updated
        if captured is None or not snapshot_source_has_capture_time(camera.snapshot_source):
            return False
        if captured.tzinfo is None:
            captured = captured.replace(tzinfo=timezone.utc)
        return minimum <= captured and product_snapshot_bytes(camera) is not None
