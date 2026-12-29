"""Coordinate Baiamonte Eufy Security bridge state."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import shutil
import tempfile
from urllib.parse import urlparse
from datetime import date, datetime, timedelta, timezone

import aiohttp
from homeassistant.components.persistent_notification import async_create
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import aiohttp_client
from homeassistant.helpers.event import async_call_later
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .const import DISCONNECTED, DOMAIN
from .eufy_security_api.api_client import ApiClient
from .eufy_security_api.camera import StreamStatus
from .eufy_security_api.exceptions import (
    CaptchaRequiredException,
    DriverNotConnectedException,
    FailedCommandException,
    HomeBaseQueryRejected,
    MultiFactorCodeRequiredException,
    WebSocketConnectionException,
)
from .eufy_security_api.product import GuestCamera
from .live_diagnostic import configured_c31, observe_c31_live
from .model import Config
from .native_connector import connector_info
from .stored_event_snapshot import SavedEventSnapshotRefresh
from .evidence import (
    aic_ai_details,
    aic_recording_bounds,
    aic_thumbnail_sources,
    cloud_ai_details,
    combined_event_person_names,
    event_merge_key,
    event_in_window,
    join_aic_event_data,
    local_ai_details,
    normalize_aic_event,
    normalize_cloud_event,
    normalize_local_event,
    normalize_face_roster,
)
from .snapshot import (
    background_capture_has_power,
    cached_snapshot_outranks_current,
    disk_cache_source,
    decode_inline_snapshot,
    evidence_identity,
    is_valid_snapshot,
    product_snapshot_bytes,
    snapshot_dimensions,
    snapshot_is_small_motion_cover,
    snapshot_needs_recovery,
    snapshot_capture_interval,
    snapshot_source_has_capture_time,
)

_LOGGER: logging.Logger = logging.getLogger(__package__)


class EufySecurityDataUpdateCoordinator(DataUpdateCoordinator):
    """Data update coordinator for integration"""

    def __init__(self, hass: HomeAssistant, config_entry: ConfigEntry) -> None:
        self.config: Config = Config.parse(config_entry)
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_method=self._update_local,
            update_interval=timedelta(seconds=self.config.sync_interval),
        )
        self._platforms = []
        self.data = {"bridge": None}
        self._session = aiohttp_client.async_get_clientsession(self.hass)
        self._api = ApiClient(self.config, self._session, self._on_error)
        self._saved_event_refresh = SavedEventSnapshotRefresh(self)
        self._api.camera_detection_listener = self._saved_event_refresh.detected
        self._reload_pending = False
        self._inventory_recovery_task: asyncio.Task | None = None
        self.last_bridge_error: str | None = None
        self._evidence_records: dict[str, dict] = {}
        self._homebase_rosters: dict[str, dict] = {}
        self._pro_evidence_lock = asyncio.Lock()
        self._homebase_queries: set[str] = set()
        self._pro_image_cache: dict[tuple[str, str, str], tuple[float, dict, int]] = {}
        self._person_recovery_pending: dict[str, datetime] = {}
        self._person_recovery_last: dict[str, float] = {}
        self._person_recovery_seen: dict[str, bool] = {}
        self._person_recovery_task: asyncio.Task | None = None
        self._person_recovery_listeners: list[tuple] = []
        self._person_recovery_resets: set[asyncio.TimerHandle] = set()
        self._evidence_video_cache: dict[str, bytes] = {}
        self._evidence_recognition_image_cache: dict[str, tuple[bytes, str]] = {}
        self._last_snapshot_event_ids: dict[str, str] = {}
        self._targeted_snapshot_refresh_at: dict[str, float] = {}
        self._snapshot_refresh_lock = asyncio.Lock()
        self.camera_snapshot_refreshers = []
        self._scheduled_snapshot_attempts: dict[str, float] = {}
        self._snapshot_maintenance_unloading = False
        self._snapshot_session_lock = asyncio.Lock()
        self._scheduled_snapshot_station: str | None = None
        self._live_diagnostic_lock = asyncio.Lock()
        self._daily_snapshot_task: asyncio.Task | None = None
        self._daily_snapshot_unsub = None
        self._snapshot_cache_task: asyncio.Task | None = None
        self._snapshot_cache_dirty = False
        self._listener_flush_handle: asyncio.TimerHandle | None = None
        self._snapshot_cache_dir = self.hass.config.path(
            ".storage", "baiamonte_eufy_snapshots"
        )

    async def initialize(self):
        """Initialize the integration"""
        try:
            # A large camera inventory must never hold Home Assistant's entire
            # startup sequence offline. The bridge can retry through the normal
            # ConfigEntryNotReady path after Core is available.
            # The Baiamonte account currently has more than fifty products. Keep
            # the conservative three-product bridge concurrency, but allow enough
            # wall time for the bounded sequential property/metadata/command
            # reads to finish on a busy HomeBase. Core's HTTP server remains
            # available while config-entry setup is pending.
            async with asyncio.timeout(180):
                await self._api.connect()
                await self._refresh_bridge_status()
                await self._restore_snapshot_cache()
                self._api.add_inventory_listener(self._on_inventory_added)
                self._inventory_recovery_task = self.hass.async_create_background_task(
                    self._recover_inventory(), "eufy_inventory_recovery"
                )
                if self.config.s380_person_from_record:
                    self._setup_person_recovery()
                self._schedule_snapshot_cache_write()
                if (
                    self._daily_snapshot_task is None
                    and self._daily_snapshot_unsub is None
                ):
                    # Defer creation until setup has returned, but do not depend
                    # on the global HA-started event. A slow unrelated integration
                    # (for example Alexa) must not prevent Eufy maintenance from
                    # starting after this integration is ready.
                    self._daily_snapshot_unsub = async_call_later(
                        self.hass, 5, self._async_start_snapshot_maintenance
                    )
        except CaptchaRequiredException as exc:
            self.config.captcha_id = exc.captcha_id
            self.config.captcha_img = exc.captcha_img
            raise ConfigEntryAuthFailed() from exc
        except MultiFactorCodeRequiredException as exc:
            self.config.mfa_required = True
            raise ConfigEntryAuthFailed() from exc
        except DriverNotConnectedException as exc:
            raise ConfigEntryNotReady() from exc
        except WebSocketConnectionException as exc:
            raise ConfigEntryNotReady() from exc
        except asyncio.TimeoutError as exc:
            raise ConfigEntryNotReady(
                "Baiamonte eufy Bridge inventory did not finish within 180 seconds"
            ) from exc

    def _on_inventory_added(self, devices, stations):
        if self.config.s380_person_from_record:
            self._setup_person_recovery()
        self.async_update_listeners()

    async def _recover_inventory(self):
        while not self._snapshot_maintenance_unloading:
            await asyncio.sleep(30)
            try:
                before = set(self.devices)
                await self._api.reconcile_inventory()
                recovered = {key: value for key, value in self.devices.items() if key not in before}
                if recovered:
                    await self._restore_snapshot_cache(recovered)
                    for product in recovered.values():
                        product.notify_state_update()
            except (asyncio.TimeoutError, WebSocketConnectionException, FailedCommandException):
                _LOGGER.debug("Bridge inventory recovery deferred")

    @property
    def platforms(self):
        """Initialized platforms list"""
        return self._platforms

    @property
    def devices(self) -> dict:
        """get devices from API"""
        return (self._api.devices or {}) if self._api else {}

    @property
    def stations(self) -> dict:
        """get stations from API"""
        return (self._api.stations or {}) if self._api else {}

    async def live_diagnostic(self, camera_serial: str) -> dict:
        """Run the configured camera's exclusive diagnostic once."""
        serial = configured_c31(self, camera_serial)
        if not self.available:
            raise ValueError("Bridge is unavailable")
        if self._live_diagnostic_lock.locked():
            raise ValueError("A live diagnostic is already running")
        async with self._live_diagnostic_lock:
            return await observe_c31_live(self._session, self.config.port, serial)

    def _setup_person_recovery(self) -> None:
        """Opt-in, S380-only reads; at most one per minute per camera and one at a time."""
        registered = {id(device) for device, _listener in self._person_recovery_listeners}
        for device in self.devices.values():
            if id(device) in registered:
                continue
            station = self.stations.get(device.properties.get("stationSerialNumber"))
            if station is None or station.model != "T8030":
                continue
            was_motion = [bool(device.properties.get("motionDetected"))]

            def changed(camera=device, previous=was_motion):
                motion = bool(camera.properties.get("motionDetected"))
                rising = motion and not previous[0]
                previous[0] = motion
                now = self.hass.loop.time()
                if not rising or now - self._person_recovery_last.get(camera.serial_no, -60) < 60:
                    return
                if len(self._person_recovery_pending) >= 8:
                    return
                self._person_recovery_last[camera.serial_no] = now
                self._person_recovery_pending[camera.serial_no] = datetime.now(timezone.utc)
                if self._person_recovery_task is None or self._person_recovery_task.done():
                    self._person_recovery_task = self.hass.async_create_background_task(
                        self._recover_record_people(), "eufy_s380_person_recovery"
                    )

            device.add_state_update_listener(changed)
            self._person_recovery_listeners.append((device, changed))

    async def _recover_record_people(self) -> None:
        while self._person_recovery_pending:
            serial, motion_at = next(iter(self._person_recovery_pending.items()))
            del self._person_recovery_pending[serial]
            await asyncio.sleep(3)
            device = self.devices.get(serial)
            if device is None or device.properties.get("personDetected"):
                continue
            station = self.stations.get(device.properties.get("stationSerialNumber"))
            if station is None or station.model != "T8030":
                continue
            try:
                async with asyncio.timeout(25):
                    raw = await station.database_query_local(
                        [serial], (motion_at - timedelta(minutes=2)).strftime("%Y%m%d"),
                        datetime.now(timezone.utc).strftime("%Y%m%d"),
                    )
                for record in raw[:200]:
                    if record.get("device_sn") != serial:
                        continue
                    ai = local_ai_details(record, s380_person_from_record=True)
                    event = normalize_local_event(record)
                    if not ai["person_from_record"] or not event.get("start"):
                        continue
                    recorded_at = datetime.fromisoformat(event["start"])
                    if not -15 <= (recorded_at - motion_at).total_seconds() <= 120:
                        continue
                    if (datetime.now(timezone.utc) - recorded_at).total_seconds() > 120:
                        continue
                    if event["event_id"] in self._person_recovery_seen or device.properties.get("personDetected"):
                        continue
                    self._person_recovery_seen[event["event_id"]] = True
                    while len(self._person_recovery_seen) > 256:
                        self._person_recovery_seen.pop(next(iter(self._person_recovery_seen)))
                    device.record_person_until = self.hass.loop.time() + 10
                    device.notify_state_update()
                    timer = [None]

                    def reset(camera=device, owner=timer):
                        self._person_recovery_resets.discard(owner[0])
                        camera.notify_state_update()

                    timer[0] = self.hass.loop.call_later(10, reset)
                    self._person_recovery_resets.add(timer[0])
                    self.hass.bus.async_fire("eufy_security_person_from_record", {
                        "event_id": event["event_id"], "device_name": device.name,
                        "recorded_at": event["start"], "recognized": False,
                    })
                    break
            except (RuntimeError, ValueError, WebSocketConnectionException, asyncio.TimeoutError):
                _LOGGER.debug("S380 recording person recovery deferred")

    @staticmethod
    def _person_key(value: object) -> str:
        """Return a conservative exact-match key for a HomeBase/HA person name."""
        return " ".join(str(value or "").strip().casefold().split())

    def _link_ha_people(self, event: dict) -> None:
        """Link recognized Eufy names to HA person entities without exposing user ids."""
        ai = event.get("ai") if isinstance(event.get("ai"), dict) else {}
        names = (
            ai.get("recognized_people")
            if isinstance(ai.get("recognized_people"), list)
            else []
        )
        if not names:
            return
        people = {}
        for state in self.hass.states.async_all("person"):
            candidates = {
                self._person_key(state.name),
                self._person_key(state.attributes.get("friendly_name")),
                self._person_key(state.entity_id.split(".", 1)[-1].replace("_", " ")),
            }
            for candidate in candidates - {""}:
                if candidate in people and people[candidate] is not state:
                    people[candidate] = None
                else:
                    people[candidate] = state
        linked = []
        for name in names[:64]:
            state = people.get(self._person_key(name))
            if state is None:
                continue
            linked.append(
                {
                    "name": str(name)[:128],
                    "entity_id": state.entity_id,
                    "user_linked": bool(state.attributes.get("user_id")),
                }
            )
        if linked:
            ai["ha_persons"] = linked
            event["ha_persons"] = linked

    async def set_mfa_and_connect(self, mfa_input: str):
        """set mfa and connect"""
        await self._api.set_mfa_and_connect(mfa_input)

    async def set_captcha_and_connect(self, captcha_id: str, captcha_input: str):
        """set captcha and connect"""
        await self._api.set_captcha_and_connect(captcha_id, captcha_input)

    async def send_message(self, message: str) -> None:
        """send message to websocket api"""
        await self._api.send_message(message)

    async def set_log_level(self, log_level: str) -> None:
        """set log level of websocket server"""
        await self._api.set_log_level(log_level)

    async def search_evidence(
        self,
        *,
        source: str = "hybrid",
        days: int = 1,
        max_results: int = 100,
        station_serial: str = "",
        device_serial: str = "",
        homebase_only: bool = False,
        recording_date: date | None = None,
    ) -> dict:
        """Search cloud-indexed and, where proven, local HomeBase records."""
        end = datetime.now(timezone.utc)
        start = end - timedelta(days=days)
        events: list[dict] = []
        warnings: list[str] = []
        local_stations = []
        if not self.available or not self.stations:
            return {"source": source, "window_days": days, "events": [], "count": 0,
                    "warnings": ["Bridge inventory is initializing; retry shortly"], "local_homebase_models": []}

        if source in {"hybrid", "cloud", "latest"}:
            try:
                raw = await self._api.get_history_events(
                    int(start.timestamp() * 1000),
                    int(end.timestamp() * 1000),
                    {
                        "stationSN": station_serial,
                        "deviceSN": device_serial,
                        "storageType": 0,
                    },
                    max_results,
                )
                for record in raw:
                    event = normalize_cloud_event(record)
                    event["ai"] = cloud_ai_details(record)
                    self._link_ha_people(event)
                    self._add_ai_image_urls(event)
                    self._remember_evidence(event["event_id"], "cloud", record)
                    events.append(event)
            except Exception as exc:
                _LOGGER.warning(
                    "Account evidence index unavailable: %s", type(exc).__name__
                )
                warnings.append(f"account_index: {type(exc).__name__}")

        if source in {"hybrid", "local", "latest"}:
            semaphore = asyncio.Semaphore(1)
            pro_semaphore = self._pro_evidence_lock

            async def query_station(station):
                # The HomeBase table view must not fan out to every standalone
                # camera merely because a legacy command list advertises a DB.
                if homebase_only and str(station.model).upper() not in {"T8030", "T9000"}:
                    return [], None, None
                if station_serial and station.serial_no != station_serial:
                    return [], None, None
                commands = set(station.commands or [])
                aic_warning = None
                aic_busy = False
                if recording_date is None and {"database_query_aic_events", "stationDatabaseQueryAicEvents"} & commands:
                    try:
                        # The Pro helper has a 60-second outer budget. Do not
                        # cancel its roster/image session after only 25 seconds.
                        is_pro = str(station.model).upper().startswith("T9000")
                        async with (pro_semaphore if is_pro else semaphore), asyncio.timeout(64 if is_pro else 25):
                            raw_aic = await station.database_query_aic_events(
                                start.isoformat(), end.isoformat(), min(max_results, 200)
                            )
                        previous = self._homebase_rosters.get(station.serial_no, {})
                        connection = connector_info(raw_aic["connector"]) if isinstance(raw_aic.get("connector"), dict) else {}
                        roster_missing = connection.get("roster_status") == "not_returned"
                        read_at = datetime.now(timezone.utc).isoformat()
                        self._homebase_rosters[station.serial_no] = {
                            "people": list(previous.get("people", [])) if roster_missing else normalize_face_roster(raw_aic.get("personBasicInfoList", []), station.serial_no),
                            "updated_at": read_at,
                            "roster_updated_at": previous.get("roster_updated_at", previous.get("updated_at")) if roster_missing else read_at,
                            "status": previous.get("status", "not_returned") if roster_missing else ("loaded" if raw_aic.get("personBasicInfoList") else "empty_or_not_returned"),
                            "connector": connection,
                            "last_attempt_status": "success",
                        }
                        notify = getattr(station, "notify_state_update", None)
                        if callable(notify): notify()
                        station_events = []
                        for record in join_aic_event_data(raw_aic):
                            record["station_sn"] = station.serial_no
                            raw_device_serial = record.get("device_sn")
                            device = self.devices.get(raw_device_serial)
                            if (
                                device is None
                                and (not device_serial or not raw_device_serial)
                                and record.get("device_channel") is not None
                            ):
                                channel = record["device_channel"]
                                matches = [
                                    candidate
                                    for candidate in self.devices.values()
                                    if candidate.properties.get("stationSerialNumber") == station.serial_no
                                    and self._device_channel(candidate) == channel
                                ]
                                if len(matches) == 1:
                                    device = matches[0]
                                    raw_device_serial = device.serial_no
                                    record["device_sn"] = raw_device_serial
                            if device_serial and raw_device_serial != device_serial:
                                continue
                            event = normalize_aic_event(record)
                            if device is not None:
                                event["device_name"] = device.name
                            event["station_name"] = station.name
                            event["ai"] = aic_ai_details(record)
                            self._link_ha_people(event)
                            self._add_ai_image_urls(event)
                            self._remember_evidence(event["event_id"], "aic", record)
                            station_events.append(event)
                        return station_events, station.model, None
                    except (
                        RuntimeError,
                        ValueError,
                        WebSocketConnectionException,
                        asyncio.TimeoutError,
                    ) as exc:
                        aic_warning = f"{station.model} AIC: {type(exc).__name__}"
                    except FailedCommandException as exc:
                        aic_busy = getattr(exc, "error_code", None) == "station_busy"
                        aic_warning = (
                            f"{station.model} AIC: HomeBase busy; retry shortly"
                            if aic_busy else f"{station.model} AIC: {type(exc).__name__}"
                        )
                        if not aic_busy:
                            _LOGGER.warning("HomeBase %s AIC command unavailable: %s", station.model, type(exc).__name__)
                    except Exception as exc:
                        _LOGGER.warning(
                            "HomeBase %s AIC evidence index unavailable: %s",
                            station.model,
                            type(exc).__name__,
                        )
                        aic_warning = f"{station.model} AIC: {type(exc).__name__}"
                if aic_warning:
                    cached = self._homebase_rosters.setdefault(station.serial_no, {"people": [], "status": "not_returned"})
                    if cached is not None:
                        cached["last_attempt_status"] = "busy" if aic_busy else "unavailable"
                        notify = getattr(station, "notify_state_update", None)
                        if callable(notify): notify()
                if source == "latest":
                    return [], station.model if aic_warning else None, aic_warning
                if str(station.model).upper().startswith("T9000"):
                    # The Pro helper already tried its supported table fallback;
                    # its direct P2P/local index is not advertised by firmware.
                    return [], station.model if aic_warning else None, aic_warning
                if "database_query_local" not in (station.commands or []):
                    # Station command capabilities are legacy CommandName values; unlike device
                    # commands, schema 21 does not snake-case them.
                    if "stationDatabaseQueryLocal" not in (station.commands or []):
                        if recording_date is not None:
                            return [], station.model, f"{station.model} local: recording index is unavailable"
                        return [], station.model if aic_warning else None, aic_warning
                serial_numbers = [device_serial] if device_serial else [
                    device.serial_no
                    for device in self.devices.values()
                    if device.properties.get("stationSerialNumber") == station.serial_no
                ]
                if not serial_numbers:
                    if recording_date is not None:
                        return [], station.model, f"{station.model} local: no assigned cameras in bridge inventory"
                    return [], None, None
                local_timeout = 30 if station.model == "T8030" else 15
                page_day = {"paginate_day": True} if recording_date and station.model == "T8030" else {}
                try:
                    async with semaphore, asyncio.timeout(local_timeout):
                        raw = await station.database_query_local(
                            serial_numbers,
                            (recording_date or start).strftime("%Y%m%d"),
                            (recording_date or end).strftime("%Y%m%d"),
                            **page_day,
                        )
                    station_events = []
                    for record in raw:
                        if record.get("device_sn") not in serial_numbers:
                            continue
                        if record.get("station_sn") not in (None, "", station.serial_no):
                            continue
                        event = normalize_local_event(record)
                        device = self.devices.get(record.get("device_sn"))
                        event["device_name"] = device.name if device else "Camera"
                        event["station_name"] = station.name
                        event["ai"] = local_ai_details(
                            record,
                            s380_person_from_record=(station.model == "T8030" and getattr(self.config, "s380_person_from_record", False)),
                        )
                        event["ai_categories"] = event["ai"]["categories"]
                        self._link_ha_people(event)
                        self._add_ai_image_urls(event)
                        self._remember_evidence(event["event_id"], "local", record)
                        station_events.append(event)
                    return station_events, station.model, aic_warning
                except (
                    RuntimeError,
                    ValueError,
                    WebSocketConnectionException,
                    asyncio.TimeoutError,
                ) as exc:
                    local_warning = f"{station.model} local: {type(exc).__name__}"
                    warning = "; ".join(filter(None, (aic_warning, local_warning)))
                    return [], station.model, warning
                except Exception as exc:
                    _LOGGER.warning(
                        "HomeBase %s evidence index unavailable: %s",
                        station.model,
                        type(exc).__name__,
                    )
                    local_warning = f"{station.model} local: {type(exc).__name__}"
                    warning = "; ".join(filter(None, (aic_warning, local_warning)))
                    return [], station.model, warning

            tasks = [
                asyncio.create_task(query_station(station))
                for station in self.stations.values()
            ]
            done, pending = await asyncio.wait(tasks, timeout=70) if tasks else (set(), set())
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
                warnings.append(f"local_index: {len(pending)} endpoint timeout")
            for task in done:
                try:
                    station_events, station_model, warning = task.result()
                except asyncio.CancelledError:
                    continue
                except Exception as exc:
                    warnings.append(f"local_index: {type(exc).__name__}")
                    continue
                events.extend(station_events)
                if station_model:
                    local_stations.append(station_model)
                if warning:
                    warnings.append(warning)

        if source != "latest" and recording_date is None:
            events = [event for event in events if event_in_window(event.get("start"), start, end)]
        merged: dict[tuple, dict] = {}
        for event in events:
            key = event_merge_key(event)
            if key in merged:
                current = merged[key]
                priority = {"account_index": 0, "homebase_local": 1, "homebase_pro_aic": 2}
                if priority.get(event.get("source"), 0) > priority.get(current.get("source"), 0):
                    current, event = event, current
                    merged[key] = current
                current["source"] = "hybrid"
                current["ai_categories"] = sorted(
                    set(current.get("ai_categories", []))
                    | set(event.get("ai_categories", []))
                )
                current["has_thumbnail"] |= event.get("has_thumbnail", False)
                current["has_video"] |= event.get("has_video", False)
                current_ai = current.setdefault("ai", {})
                incoming_ai = event.get("ai", {})
                current_ai["categories"] = sorted(
                    set(current_ai.get("categories", []))
                    | set(incoming_ai.get("categories", []))
                )
                if isinstance(incoming_ai.get("crops"), list) and incoming_ai["crops"]:
                    current_ai["crops"] = incoming_ai["crops"]
                if incoming_ai.get("faces"):
                    current_ai["faces"] = incoming_ai["faces"]
                names = combined_event_person_names(current, event)
                if names:
                    current_ai["recognized_people"] = names
                    current_ai.pop("ha_persons", None)
                    current.pop("ha_persons", None)
                    self._link_ha_people(current)
            else:
                merged[key] = event
        result = sorted(
            merged.values(), key=lambda event: event.get("start") or "", reverse=True
        )[:max_results]
        for event in result:
            event_id = event["event_id"]
            if event.get("has_thumbnail"):
                event["thumbnail_url"] = f"/api/baiamonte_eufy/evidence/{event_id}/thumbnail"
            if event.get("has_video"):
                event["video_url"] = f"/api/baiamonte_eufy/evidence/{event_id}/video"
                if event_id in self._evidence_video_cache:
                    event["cached_video_url"] = event["video_url"] + "/cached"
            if event.get("has_thumbnail") or event.get("has_video"):
                event["recognition_image_url"] = (
                    f"/api/baiamonte_eufy/evidence/{event_id}/recognition-image"
                )
        return {
            "source": source,
            "window_days": days,
            "count": len(result),
            "local_homebase_models": sorted(set(local_stations)),
            "warnings": warnings,
            "events": result,
        }

    async def homebase_cloud_query(
        self,
        *,
        profile: str,
        query: str,
        station_serial: str | None = None,
        category: str | None = None,
        expected_name: str | None = None,
    ) -> dict:
        """Compare exact station inventory without selecting another account or opening media."""
        if not self.available:
            raise ValueError("Bridge is unavailable.")
        if profile == "primary":
            station = self.stations.get(station_serial) if station_serial else None
            if station is None or station.model not in {"T8030", "T9000"}:
                raise ValueError("Select an exact configured S380 or HomeBase Pro serial.")
        elif station_serial is not None:
            raise ValueError("The Guest query uses only the separate Guest camera's resolved parent.")
        if query == "guest_camera_inventory" and profile != "guest":
            raise ValueError("The camera inventory check requires the separate Guest profile.")
        if category is not None and query != "device_descriptor":
            raise ValueError("The category option applies only to device descriptors.")

        request = {
            "profile": profile, "query": query,
            **({"stationSerial": station_serial} if station_serial is not None else {}),
            **({"category": category} if category is not None else {}),
            **({"expectedName": expected_name} if expected_name is not None else {}),
        }
        try:
            return await self._api.homebase_cloud_query(request)
        except (WebSocketConnectionException, DriverNotConnectedException):
            return {"status": "bridge_unavailable"}

    async def homebase_query(
        self,
        *,
        station_serial: str,
        query: str,
        start_date: date | None = None,
        end_date: date | None = None,
        camera_serial: str | None = None,
        event_type: int | None = None,
        detection_type: int | None = None,
        storage_type: int | None = None,
        max_results: int | None = None,
    ) -> dict:
        """Run one known read-only query against one primary-inventory HomeBase."""
        station = self.stations.get(station_serial)
        if station is None or station.model not in {"T8030", "T9000"}:
            raise ValueError("Select an exact configured S380 or HomeBase Pro serial.")
        if not self.available:
            raise ValueError("Bridge is unavailable.")

        supported = (
            {"station_status", "s380_recordings", "s380_recording_dates", "s380_storage"}
            if station.model == "T8030" else {"station_status", "pro_recordings"}
        )
        if query not in supported:
            raise ValueError("This query is not supported by the selected HomeBase model.")

        response = {"station_model": station.model, "query": query}
        recording_query = query in {"s380_recordings", "s380_recording_dates", "pro_recordings"}
        if not recording_query and any(
            value is not None for value in (start_date, end_date, camera_serial, event_type, detection_type, storage_type, max_results)
        ):
            raise ValueError("Recording parameters require a recording query.")
        if query == "station_status":
            return {
                **response, "status": "ok", "firmware": station.software_version,
                "connected": station.properties.get("connected"),
                "emmc_info_present": bool(station.properties.get("storageInfoEmmc")),
                "disk_info_present": bool(station.properties.get("storageInfoHdd")),
                "supported_queries": sorted(supported),
            }

        if recording_query:
            end_date = end_date or start_date
            if (start_date is None or end_date is None or end_date == date.max
                    or not 0 <= (end_date - start_date).days <= 6):
                raise ValueError("Enter a recording date range of one to seven days.")
            if query == "pro_recordings" and any(value is not None for value in (event_type, detection_type, storage_type)):
                raise ValueError("These filter fields are only supported by S380 recording queries.")
            if query != "pro_recordings" and max_results is not None:
                raise ValueError("A result limit is only supported by the Pro recording query.")

            camera_ids = {
                device.serial_no for device in self.devices.values()
                if not isinstance(device, GuestCamera)
                and device.properties.get("stationSerialNumber") == station_serial
                and device.is_camera
            }
            if camera_serial and camera_serial not in camera_ids:
                raise ValueError("Enter a camera from the selected HomeBase's primary inventory.")
            if not camera_ids:
                raise ValueError("No eligible paired cameras are registered on this HomeBase.")

        if station_serial in self._homebase_queries:
            return {**response, "status": "busy"}
        self._homebase_queries.add(station_serial)
        try:
            if query == "s380_storage":
                await self._api.get_storage_info(station_serial)
                return {**response, "status": "requested"}

            if query == "pro_recordings":
                if self._pro_evidence_lock.locked():
                    return {**response, "status": "busy"}
                start = datetime.combine(start_date, datetime.min.time(), tzinfo=timezone.utc)
                end = datetime.combine(end_date + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)
                async with self._pro_evidence_lock:
                    catalog = await station.database_query_aic_events(start.isoformat(), end.isoformat(), max_results or 100)
                if not isinstance(catalog, dict):
                    return {**response, "status": "invalid_response"}
                records = join_aic_event_data(catalog)
            else:
                method = station.database_query_by_date if query == "s380_recording_dates" else station.database_query_local
                records = await method(
                    [camera_serial] if camera_serial else sorted(camera_ids),
                    start_date.strftime("%Y%m%d"), end_date.strftime("%Y%m%d"),
                    event_type or 0, detection_type or 0, storage_type or 0,
                )

            if not isinstance(records, list):
                return {**response, "status": "invalid_response"}
            requested_cameras = {camera_serial} if camera_serial else camera_ids
            exact_records = sum(
                1 for row in records if isinstance(row, dict)
                and row.get("station_sn") in (None, "", station_serial)
                and row.get("device_sn") in requested_cameras
            )
            return {
                **response, "status": "ok", "records_received": len(records),
                "records_attributed_to_requested_cameras": exact_records,
            }
        except HomeBaseQueryRejected as exc:
            return {**response, "status": "station_rejected", "return_code": exc.return_code}
        except (WebSocketConnectionException, DriverNotConnectedException):
            return {**response, "status": "bridge_unavailable"}
        except asyncio.TimeoutError:
            return {**response, "status": "timeout"}
        except FailedCommandException as exc:
            return {**response, "status": "busy" if exc.error_code == "station_busy" else "command_failed"}
        except RuntimeError:
            return {**response, "status": "command_failed"}
        finally:
            self._homebase_queries.remove(station_serial)

    async def homebase_tables(
        self, *, days: int = 1, station_serial: str = "", recording_date: date | None = None
    ) -> dict:
        """Read bounded supported tables through the existing authenticated evidence route."""
        if recording_date is not None:
            station = self.stations.get(station_serial)
            if not station or station.model != "T8030":
                raise ValueError("A recording date requires the serial of a configured S380 HomeBase.")
        result = await self.search_evidence(
            source="local", days=days, max_results=200, station_serial=station_serial,
            homebase_only=True, recording_date=recording_date,
        )
        stations = []
        for station in self.stations.values():
            if station_serial and station.serial_no != station_serial:
                continue
            if station.model not in {"T8030", "T9000"}:
                continue
            cached = self._homebase_rosters.get(station.serial_no)
            people = [dict(person) for person in (cached or {}).get("people", [])]
            for person in people:
                if person["recognized"]:
                    linked = {"ai": {"recognized_people": [person["name"]]}}
                    self._link_ha_people(linked)
                    person["ha_persons"] = linked.get("ha_persons", [])
            stations.append({"name": station.name, "model": station.model, "people": people,
                             "roster_updated_at": (cached or {}).get("roster_updated_at", (cached or {}).get("updated_at")),
                             "last_read_at": (cached or {}).get("updated_at"),
                             "roster_status": cached.get("status", "loaded") if cached else "not_returned",
                             "connector": dict((cached or {}).get("connector", {})),
                             "last_attempt_status": (cached or {}).get("last_attempt_status", "not_read")})
        response = {"stations": stations, "recordings": result["events"], "warnings": result.get("warnings", []),
                    "updated_at": datetime.now(timezone.utc).isoformat(), "limit": 200}
        if recording_date is not None:
            response["recording_date"] = recording_date.isoformat()
        return response

    def _remember_evidence(self, event_id: str, source: str, record: dict) -> None:
        """Keep bounded raw lookup material in memory for protected media requests."""
        self._evidence_records[event_id] = {"source": source, "record": record}
        while len(self._evidence_records) > 2000:
            self._evidence_records.pop(next(iter(self._evidence_records)))

    async def _daily_snapshot_loop(self) -> None:
        """Refresh event covers and bounded stills without delaying startup."""
        try:
            # Let inventory settle. Cloud evidence is inexpensive enough to poll
            # twice an hour; every fourth pass also reconciles the HomeBase Pro
            # AIC index. Neither path starts a livestream.
            await asyncio.sleep(60)
            cycle = 0
            while True:
                cycle_started = self.hass.loop.time()
                try:
                    async with asyncio.timeout(10 * 60):
                        source = (
                            "latest" if cycle > 0 and cycle % 4 == 0 else "cloud"
                        )
                        summary = await self.refresh_latest_snapshots(
                            source=source,
                            # Long serial-scoped recovery is useful for cameras
                            # with no pixels, but it must not hold normal event
                            # freshness behind several sleeping HomeBases.
                            recover_missing=cycle > 0 and cycle % 12 == 0,
                        )
                        _LOGGER.info(
                            "Non-live Eufy snapshot refresh completed: "
                            "source=%s updated=%s unchanged=%s indexed=%s",
                            source,
                            summary["updated"],
                            summary["unchanged"],
                            summary["indexed_events"],
                        )
                except (
                    asyncio.TimeoutError,
                    RuntimeError,
                    WebSocketConnectionException,
                ) as exc:
                    _LOGGER.warning(
                        "Non-live snapshot refresh was deferred: %s",
                        type(exc).__name__,
                    )
                except Exception as exc:  # Keep the lifecycle worker alive.
                    _LOGGER.exception(
                        "Non-live snapshot refresh failed: %s", type(exc).__name__
                    )
                # A missing cloud index must not prevent a quiet camera's
                # bounded still from being refreshed independently.
                try:
                    async with asyncio.timeout(7 * 60):
                        captures = await self._refresh_due_camera_snapshots()
                        _LOGGER.info("Snapshot freshness maintenance: attempted=%s captured=%s deferred=%s",
                                     captures["attempted"], captures["captured"], captures["deferred"])
                except Exception as exc:
                    _LOGGER.warning("Snapshot freshness maintenance deferred: %s", type(exc).__name__)
                cycle += 1
                await asyncio.sleep(max(60, 30 * 60 - (self.hass.loop.time() - cycle_started)))
        except asyncio.CancelledError:
            return

    @property
    def snapshot_refresh_managed(self) -> bool:
        """Tell consumers whether the full-inventory maintenance worker is alive."""
        return self._daily_snapshot_task is not None and not self._daily_snapshot_task.done()

    async def _refresh_due_camera_snapshots(self) -> dict:
        """Refresh at most three old stills sequentially, leaving user streams alone."""
        summary = {"attempted": 0, "captured": 0, "deferred": False}
        # An explicit disconnect invalidates the previous attempt cooldown.
        # A camera that rejoins can recover on the very next idle pass.
        for serial in tuple(self._scheduled_snapshot_attempts):
            device = self.devices.get(serial)
            if device is None or device.properties.get("connected") is False:
                self._scheduled_snapshot_attempts.pop(serial)
        if not self.available or self._pro_evidence_lock.locked() or any(
            getattr(device, "stream_status", StreamStatus.IDLE) != StreamStatus.IDLE
            for device in self.devices.values()
        ):
            summary["deferred"] = True
            return summary
        now = datetime.now(timezone.utc)
        clock = self.hass.loop.time()
        candidates = []
        quality_candidates = []
        for refresh in self.camera_snapshot_refreshers:
            product = getattr(getattr(refresh, "__self__", None), "product", None)
            if product is None or self.devices.get(product.serial_no) is not product:
                continue
            metadata = getattr(product, "metadata", None)
            if (product.properties.get("connected") is False or product.properties.get("enabled") is False
                    or not background_capture_has_power(product.properties, metadata)):
                continue
            interval = snapshot_capture_interval(product.properties, metadata)
            last_attempt = self._scheduled_snapshot_attempts.get(product.serial_no)
            if last_attempt is not None and clock - last_attempt < interval.total_seconds():
                continue
            updated = getattr(product, "image_last_updated", None)
            if isinstance(updated, datetime):
                updated = updated.replace(tzinfo=timezone.utc) if updated.tzinfo is None else updated
            source = getattr(product, "snapshot_source", None)
            frame = product_snapshot_bytes(product)
            known = isinstance(updated, datetime) and snapshot_source_has_capture_time(source) and is_valid_snapshot(frame)
            if known and -timedelta(minutes=5) <= now - updated < interval:
                if (last_attempt is None or clock - last_attempt >= 18 * 60 * 60) and snapshot_is_small_motion_cover(frame, source):
                    quality_candidates.append((last_attempt if last_attempt is not None else -1, updated.timestamp(), refresh, product, True))
                continue
            candidates.append((last_attempt if last_attempt is not None else -1,
                               updated.timestamp() if known else 0, refresh, product, False))
        # Give small event covers a turn even while other cameras lack a usable
        # still. Keep the same total budget and at least two slots for recovery.
        ordered = sorted(candidates, key=lambda value: value[:2])
        batch = ordered[: 2 if quality_candidates else 3]
        if batch and all(item[1] == 0 for item in batch):
            # Keep a turn for a dated but stale still even when several
            # cameras have no usable image and may be unreachable.
            dated = next((item for item in ordered if item[1] != 0), None)
            if dated is not None:
                batch[-1] = dated
        if quality_candidates:
            batch.append(min(quality_candidates, key=lambda value: value[:2]))
        for _, _, refresh, product, upgrade_cover in batch:
            async with self._snapshot_session_lock:
                if (self.devices.get(product.serial_no) is not product
                        or product.properties.get("connected") is False
                        or product.properties.get("enabled") is False
                        or not background_capture_has_power(product.properties, getattr(product, "metadata", None))):
                    continue
                # A user may open a stream after selection. Never start a background
                # capture beside it, including on another camera attached to its hub.
                if not self.available or self._pro_evidence_lock.locked() or any(
                    getattr(device, "stream_status", StreamStatus.IDLE) != StreamStatus.IDLE
                    for device in self.devices.values()
                ):
                    summary["deferred"] = True
                    break
                self._scheduled_snapshot_attempts[product.serial_no] = self.hass.loop.time()
                summary["attempted"] += 1
                self._scheduled_snapshot_station = product.properties.get("stationSerialNumber")
                try:
                    async with asyncio.timeout(125):
                        options = {"upgrade_cover": True} if upgrade_cover else {}
                        if await refresh(force=False, **options):
                            summary["captured"] += 1
                except Exception as exc:  # One camera cannot starve the remaining inventory.
                    _LOGGER.warning("Scheduled still capture deferred: %s", type(exc).__name__)
                finally:
                    self._scheduled_snapshot_station = None
            if summary["attempted"] < len(batch):
                await asyncio.sleep(5)
        self._scheduled_snapshot_attempts = {
            serial: attempted for serial, attempted in self._scheduled_snapshot_attempts.items()
            if serial in self.devices
        }
        return summary

    @callback
    def _async_start_snapshot_maintenance(self, _now: datetime) -> None:
        """Start snapshot maintenance after this integration has completed setup."""
        self._daily_snapshot_unsub = None
        self._start_daily_snapshot_task()

    @callback
    def _start_daily_snapshot_task(self) -> None:
        """Create the lifecycle-managed daily snapshot worker."""
        if self._daily_snapshot_task is None:
            self._daily_snapshot_task = self.hass.async_create_background_task(
                self._daily_snapshot_loop(),
                "baiamonte_eufy_snapshot_refresh",
            )
            self._daily_snapshot_task.add_done_callback(self._publish_snapshot_maintenance_state)
            self._publish_snapshot_maintenance_state()

    @callback
    def _publish_snapshot_maintenance_state(self, _task=None) -> None:
        """Publish worker ownership to cameras without refreshing every device entity."""
        if self._snapshot_maintenance_unloading:
            return
        for refresh in self.camera_snapshot_refreshers:
            entity = getattr(refresh, "__self__", None)
            product = getattr(entity, "product", None)
            if (product is not None and self.devices.get(product.serial_no) is product
                    and getattr(entity, "hass", None) is not None):
                entity.async_write_ha_state()

    async def refresh_latest_snapshots(
        self, *, source: str = "latest", recover_missing: bool = False
    ) -> dict:
        """Run one non-live snapshot refresh and reject overlapping refreshes."""
        if self._snapshot_refresh_lock.locked():
            return {
                "updated": 0,
                "unchanged": 0,
                "matched_by_serial": 0,
                "matched_by_channel": 0,
                "matched_by_name": 0,
                "scheduled_live_captures": 0,
                "indexed_events": 0,
                "targeted_queries": 0,
                "targeted_events": 0,
                "thumbnail_failures": 0,
                "deferred": True,
                "warnings": ["snapshot refresh already running"],
            }
        async with self._snapshot_refresh_lock:
            return await self._refresh_latest_snapshots_unlocked(
                source=source, recover_missing=recover_missing
            )

    async def _refresh_latest_snapshots_unlocked(
        self, *, source: str, recover_missing: bool
    ) -> dict:
        """Select the newest cloud/HomeBase thumbnail for every matching camera."""
        # The account index includes event metadata for HomeBase-backed cameras
        # without opening dozens of local station database sessions in the
        # background. Full local history remains an explicit panel action.
        result = await self.search_evidence(source=source, days=7, max_results=500)
        events_by_serial: dict[str, list[dict]] = {}
        events_by_channel: dict[tuple[str, int], list[dict]] = {}
        latest_by_name: dict[str, dict] = {}
        cameras_by_name: dict[str, int] = {}
        cameras_by_channel: dict[tuple[str, int], int] = {}
        for device in self.devices.values():
            if not getattr(device, "is_camera", False):
                continue
            name = self._snapshot_name(device.name)
            cameras_by_name[name] = cameras_by_name.get(name, 0) + 1
            station = device.properties.get("stationSerialNumber")
            channel = self._device_channel(device)
            if station and channel is not None:
                key = (str(station), channel)
                cameras_by_channel[key] = cameras_by_channel.get(key, 0) + 1

        def index_event(event: dict) -> None:
            if not event.get("thumbnail_url"):
                return
            retained = self._evidence_records.get(event.get("event_id"), {})
            serial, station, channel = evidence_identity(retained)
            if serial:
                events_by_serial.setdefault(serial, []).append(event)
            if station and channel is not None:
                events_by_channel.setdefault((station, channel), []).append(event)
            if serial is None and station is None and channel is None:
                name = self._snapshot_name(event.get("device_name"))
                if name:
                    latest_by_name.setdefault(name, event)

        def identity_matches(event, device, station, channel):
            serial, event_station, event_channel = evidence_identity(
                self._evidence_records.get(event.get("event_id"), {})
            )
            return (
                (serial is None or serial == device.serial_no)
                and (not station or event_station is None or event_station == station)
                and (channel is None or event_channel is None or event_channel == channel)
            )

        for event in result.get("events", []):
            index_event(event)

        # A busy multi-home account can fill the broad result window before a
        # quiet camera's last event appears.  Query only cameras that still have
        # no fresh, dated pixels by immutable serial, over the full supported
        # history window.  Quiet solar cameras can legitimately keep the same
        # cover for months, so use a one-year serial-scoped window while keeping
        # the response capped at twenty rows.  This remains cloud/HomeBase evidence retrieval: it
        # never starts P2P or live video.  Rate-limit misses so the twice-hourly
        # maintenance worker does not repeatedly scan dormant cameras.
        now = self.hass.loop.time()
        targeted_devices = [
            device
            for device in self.devices.values()
            if recover_missing
            if getattr(device, "is_camera", False)
            and snapshot_needs_recovery(
                product_snapshot_bytes(device),
                getattr(device, "image_last_updated", None),
                datetime.now(timezone.utc),
                source=getattr(device, "snapshot_source", None),
            )
            and not any(
                identity_matches(event, device, str(device.properties.get("stationSerialNumber") or ""),
                                 self._device_channel(device))
                for event in events_by_serial.get(device.serial_no, ())
            )
            and (device.serial_no not in self._targeted_snapshot_refresh_at
                 or now - self._targeted_snapshot_refresh_at[device.serial_no] >= 6 * 60 * 60)
        ]
        targeted_events = 0
        targeted_warnings: list[str] = []
        semaphore = asyncio.Semaphore(2)

        station_query_locks: dict[str, asyncio.Lock] = {}

        async def query_missing_camera(device):
            station_serial = str(device.properties.get("stationSerialNumber") or "")
            station = self.stations.get(station_serial)
            query_source = "cloud" if source == "latest" and str(getattr(station, "model", "")).startswith("T9000") else "hybrid"
            station_lock = station_query_locks.setdefault(station_serial or device.serial_no, asyncio.Lock())
            try:
                async with semaphore, station_lock, asyncio.timeout(35):
                    self._targeted_snapshot_refresh_at[device.serial_no] = self.hass.loop.time()
                    return await self.search_evidence(
                        source=query_source,
                        days=365,
                        max_results=20,
                        station_serial=str(
                            device.properties.get("stationSerialNumber") or ""
                        ),
                        device_serial=device.serial_no,
                    )
            except (RuntimeError, asyncio.TimeoutError, WebSocketConnectionException) as exc:
                return {"events": [], "warnings": [f"targeted snapshot: {type(exc).__name__}"]}

        if targeted_devices:
            targeted_results = await asyncio.gather(
                *(query_missing_camera(device) for device in targeted_devices)
            )
            for targeted in targeted_results:
                targeted_warnings.extend(targeted.get("warnings", []))
                for event in targeted.get("events", []):
                    index_event(event)
                    targeted_events += 1

        updated = 0
        unchanged = 0
        thumbnail_failures = 0
        matched_by_serial = 0
        matched_by_channel = 0
        matched_by_name = 0
        pending_thumbnails = []
        for device in self.devices.values():
            if not getattr(device, "is_camera", False):
                continue
            station_value = device.properties.get("stationSerialNumber")
            station = str(station_value) if station_value else None
            channel = self._device_channel(device)
            event = next(
                (candidate for candidate in events_by_serial.get(device.serial_no, ())
                 if identity_matches(candidate, device, station, channel)),
                None,
            )
            if event is not None:
                matched_by_serial += 1
            elif station and channel is not None and cameras_by_channel.get((station, channel)) == 1:
                event = next(
                    (candidate for candidate in events_by_channel.get((station, channel), ())
                     if identity_matches(candidate, device, station, channel)),
                    None,
                )
                if event is not None:
                    matched_by_channel += 1
            if event is None:
                device_name = self._snapshot_name(device.name)
                if cameras_by_name.get(device_name) == 1:
                    event = latest_by_name.get(device_name)
                    if event is not None:
                        matched_by_name += 1
            if event is None:
                continue
            event_id = event["event_id"]
            try:
                event_time = datetime.fromisoformat(
                    event["start"].replace("Z", "+00:00")
                )
                if event_time.tzinfo is None:
                    event_time = event_time.replace(tzinfo=timezone.utc)
            except (AttributeError, TypeError, ValueError):
                event_time = None
            current_time = getattr(device, "image_last_updated", None)
            if current_time is not None and current_time.tzinfo is None:
                current_time = current_time.replace(tzinfo=timezone.utc)
            if (
                event_time is not None
                and current_time is not None
                and snapshot_source_has_capture_time(
                    getattr(device, "snapshot_source", None)
                )
                and event_time <= current_time
                and self._valid_snapshot(product_snapshot_bytes(device))
            ):
                self._last_snapshot_event_ids[device.serial_no] = event_id
                unchanged += 1
                continue
            if (
                self._last_snapshot_event_ids.get(device.serial_no) == event_id
                and self._valid_snapshot(product_snapshot_bytes(device))
            ):
                unchanged += 1
                continue
            pending_thumbnails.append((device, event, event_id, event_time))

        # HomeBase Pro reads share one bridge control slot. Queue exact stored
        # events before starting their deadline so waiting for another image
        # cannot consume the 63 seconds available to the station download.
        thumbnail_semaphore = asyncio.Semaphore(4)
        pro_thumbnail_slot = asyncio.Lock()

        def is_pro_thumbnail(device, event_id):
            serial, station, channel = evidence_identity(self._evidence_records.get(event_id, {}))
            if not station or station != device.properties.get("stationSerialNumber"):
                return False
            camera_matches = serial == device.serial_no if serial else (
                channel is not None and channel == self._device_channel(device)
            )
            return camera_matches and str(getattr(self.stations.get(station), "model", "")).startswith("T9000")

        async def download_thumbnail(item):
            device, event, event_id, event_time = item
            try:
                if is_pro_thumbnail(device, event_id):
                    # Allow one signed cloud attempt, Pro admission and the
                    # stored-image worker within the overall refresh budget.
                    async with pro_thumbnail_slot, thumbnail_semaphore, asyncio.timeout(100):
                        content, content_type = await self.evidence_thumbnail(event_id)
                else:
                    async with thumbnail_semaphore, asyncio.timeout(8):
                        content, content_type = await self.evidence_thumbnail(event_id)
            except (ValueError, RuntimeError, asyncio.TimeoutError, FailedCommandException, WebSocketConnectionException, aiohttp.ClientError):
                return None
            if not self._valid_snapshot(content):
                return None
            return device, event, event_id, event_time, content, content_type

        tasks = [asyncio.create_task(download_thumbnail(item)) for item in pending_thumbnails]
        completed_count = 0
        try:
            # Also bound manual refreshes when many cameras share the Pro.
            for completed in asyncio.as_completed(tasks, timeout=240):
                thumbnail = await completed
                completed_count += 1
                if thumbnail is None:
                    thumbnail_failures += 1
                    continue
                device, event, event_id, event_time, content, content_type = thumbnail
                if self.devices.get(device.serial_no) is not device:
                    continue
                current_time = getattr(device, "image_last_updated", None)
                if current_time is not None and current_time.tzinfo is None:
                    current_time = current_time.replace(tzinfo=timezone.utc)
                if (
                    current_time is not None
                    and snapshot_source_has_capture_time(getattr(device, "snapshot_source", None))
                    and (event_time is None or current_time >= event_time)
                    and self._valid_snapshot(product_snapshot_bytes(device))
                ):
                    # A live or push image can arrive while the saved file is
                    # queued. Recheck its capture time before writing the cache.
                    unchanged += 1
                    continue
                device.properties["picture"] = {
                    "data": content,
                    "type": {"mime": content_type},
                }
                device.image_last_updated = event_time
                device.snapshot_source = event.get("source") or "hybrid_index"
                self._last_snapshot_event_ids[device.serial_no] = event_id
                device.notify_state_update()
                # Fast covers are published while a slow HomeBase is pending.
                self._schedule_snapshot_cache_write()
                updated += 1
        except asyncio.TimeoutError:
            thumbnail_failures += len(tasks) - completed_count
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

        if updated:
            self.async_set_updated_data(self.data)
            self._schedule_snapshot_cache_write()
        return {
            "updated": updated,
            "unchanged": unchanged,
            "matched_by_serial": matched_by_serial,
            "matched_by_channel": matched_by_channel,
            "matched_by_name": matched_by_name,
            # P2P/FFmpeg snapshot capture is deliberately excluded from this
            # background worker. On camera-heavy accounts it can starve Core and
            # Supervisor even when sessions are serialized. Live stays explicit.
            "scheduled_live_captures": 0,
            "indexed_events": len(result.get("events", [])),
            "targeted_queries": len(targeted_devices),
            "targeted_events": targeted_events,
            "thumbnail_failures": thumbnail_failures,
            "deferred": False,
            "warnings": [*result.get("warnings", []), *targeted_warnings],
        }

    @staticmethod
    def _snapshot_name(value) -> str:
        return "".join(character for character in str(value or "").lower() if character.isalnum())

    @staticmethod
    def _device_channel(device) -> int | None:
        """Return the camera channel across current and legacy bridge spellings."""
        for key in ("deviceChannel", "device_channel", "channel"):
            value = device.properties.get(key)
            try:
                parsed = int(value)
            except (TypeError, ValueError):
                continue
            if 0 <= parsed <= 255:
                return parsed
        return None

    @staticmethod
    def _valid_snapshot(content: bytes) -> bool:
        return is_valid_snapshot(content)

    @callback
    def async_update_listeners(self) -> None:
        """Coalesce bridge bursts into one estate-wide entity refresh."""
        # Every product uses this coordinator as its state listener.  With more
        # than 2,000 Eufy entities, immediately refreshing every listener for
        # every property event can monopolize Core for several seconds.  Keep
        # the latest product values in memory immediately, but publish them to
        # Home Assistant at most once per second.
        if self._listener_flush_handle is None:
            self._listener_flush_handle = self.hass.loop.call_later(
                1.0, self._flush_entity_updates
            )

    @callback
    def _flush_entity_updates(self) -> None:
        """Publish the newest coalesced product state to Home Assistant."""
        self._listener_flush_handle = None
        super().async_update_listeners()
        self._schedule_snapshot_cache_write()

    @callback
    def _schedule_snapshot_cache_write(self) -> None:
        """Coalesce bridge property bursts into one background cache writer."""
        self._snapshot_cache_dirty = True
        if self._snapshot_cache_task is None or self._snapshot_cache_task.done():
            self._snapshot_cache_task = self.hass.async_create_background_task(
                self._snapshot_cache_writer(),
                "baiamonte_eufy_snapshot_cache",
            )

    async def _snapshot_cache_writer(self) -> None:
        """Atomically persist valid camera snapshots without blocking Core."""
        try:
            while self._snapshot_cache_dirty:
                self._snapshot_cache_dirty = False
                records = []
                for device in self.devices.values():
                    if not getattr(device, "is_camera", False):
                        continue
                    try:
                        content = device.picture_bytes
                    except (KeyError, TypeError, ValueError):
                        continue
                    if not self._valid_snapshot(content):
                        continue
                    picture = device.properties.get("picture") or {}
                    image_type = picture.get("type") if isinstance(picture, dict) else {}
                    updated_at = device.image_last_updated
                    records.append(
                        (
                            self._snapshot_cache_key(device.serial_no),
                            content,
                            {
                                "updated_at": (
                                    updated_at.isoformat() if updated_at else None
                                ),
                                "source": device.snapshot_source or "push_cache",
                                "mime": (
                                    image_type.get("mime")
                                    if isinstance(image_type, dict)
                                    else None
                                )
                                or "image/jpeg",
                            },
                        )
                    )
                await asyncio.to_thread(
                    self._write_snapshot_records,
                    self._snapshot_cache_dir,
                    records,
                )
        except (OSError, ValueError) as exc:
            _LOGGER.warning("Snapshot disk cache write deferred: %s", type(exc).__name__)

    async def async_persist_snapshot_capture(self, device) -> bool:
        """Confirm the captured bytes/time are durable before reporting success."""
        if self.devices.get(device.serial_no) is not device:
            return False
        content = product_snapshot_bytes(device)
        captured_at = device.image_last_updated
        if not self._valid_snapshot(content) or captured_at is None:
            return False
        self._schedule_snapshot_cache_write()
        try:
            async with asyncio.timeout(10):
                await asyncio.shield(self._snapshot_cache_task)
                record = await asyncio.to_thread(
                    self._read_snapshot_record,
                    self._snapshot_cache_dir,
                    self._snapshot_cache_key(device.serial_no),
                )
        except (OSError, asyncio.TimeoutError):
            return False
        return bool(
            record
            and record[0] == content
            and record[1].get("updated_at") == captured_at.isoformat()
        )

    async def _restore_snapshot_cache(self, devices=None) -> None:
        """Restore the last valid image for cameras missing one after restart."""
        restored = 0
        for device in (self.devices if devices is None else devices).values():
            if not getattr(device, "is_camera", False):
                continue
            cached = await asyncio.to_thread(
                self._read_snapshot_record,
                self._snapshot_cache_dir,
                self._snapshot_cache_key(device.serial_no),
            )
            if cached is None:
                continue
            content, metadata = cached
            if not self._valid_snapshot(content):
                continue
            current = b""
            try:
                current = device.picture_bytes
            except (KeyError, TypeError, ValueError):
                pass
            try:
                cached_updated_at = datetime.fromisoformat(
                    metadata["updated_at"].replace("Z", "+00:00")
                )
            except (AttributeError, KeyError, TypeError, ValueError):
                cached_updated_at = None
            if self._valid_snapshot(current):
                if hashlib.sha256(current).digest() != hashlib.sha256(content).digest():
                    if not cached_snapshot_outranks_current(
                        device.snapshot_source,
                        device.image_last_updated,
                        metadata.get("source"),
                        cached_updated_at,
                    ):
                        continue
                    device.properties["picture"] = {
                        "data": content,
                        "type": {"mime": metadata.get("mime") or "image/jpeg"},
                    }
                    restored += 1
            else:
                device.properties["picture"] = {
                    "data": content,
                    "type": {"mime": metadata.get("mime") or "image/jpeg"},
                }
                restored += 1
            device.image_last_updated = cached_updated_at
            device.snapshot_source = disk_cache_source(metadata.get("source"))
        if restored:
            _LOGGER.info("Restored %s durable Eufy camera snapshots", restored)

    @staticmethod
    def _snapshot_cache_key(serial_no: str) -> str:
        return hashlib.sha256(str(serial_no).encode("utf-8")).hexdigest()[:32]

    @staticmethod
    def _write_snapshot_records(cache_dir: str, records: list[tuple]) -> None:
        os.makedirs(cache_dir, mode=0o700, exist_ok=True)
        for key, content, metadata in records:
            image_path = os.path.join(cache_dir, f"{key}.img")
            metadata_path = os.path.join(cache_dir, f"{key}.json")
            image_temp = f"{image_path}.tmp"
            metadata_temp = f"{metadata_path}.tmp"
            with open(image_temp, "wb") as stream:
                stream.write(content)
            with open(metadata_temp, "w", encoding="utf-8") as stream:
                json.dump(metadata, stream, separators=(",", ":"))
            os.replace(image_temp, image_path)
            os.replace(metadata_temp, metadata_path)

    @staticmethod
    def _read_snapshot_record(cache_dir: str, key: str) -> tuple[bytes, dict] | None:
        try:
            with open(os.path.join(cache_dir, f"{key}.img"), "rb") as stream:
                content = stream.read(10 * 1024 * 1024 + 1)
            with open(
                os.path.join(cache_dir, f"{key}.json"),
                encoding="utf-8",
            ) as stream:
                metadata = json.load(stream)
        except (FileNotFoundError, OSError, ValueError, json.JSONDecodeError):
            return None
        return content, metadata if isinstance(metadata, dict) else {}

    @staticmethod
    def _add_ai_image_urls(event: dict) -> None:
        """Add opaque protected image routes to AI face/crop descriptions."""
        details = event.get("ai", {})
        items = details.get("faces") or details.get("crops") or []
        for index, item in enumerate(items):
            if item.get("has_image"):
                image_index = item.get("image_index")
                if image_index is None:
                    position = item.get("position")
                    image_index = position - 1 if type(position) is int else index
                if type(image_index) is int and 0 <= image_index < 128:
                    item["image_url"] = (
                        f"/api/baiamonte_eufy/evidence/{event['event_id']}/ai/{image_index}"
                    )

    def _evidence(self, event_id: str) -> tuple[str, dict]:
        cached = self._evidence_records.get(event_id)
        if cached is None:
            raise KeyError(event_id)
        return cached["source"], cached["record"]

    @staticmethod
    def _buffer_bytes(value) -> bytes:
        """Decode base64 text or a Node Buffer JSON object."""
        if isinstance(value, dict):
            if isinstance(value.get("data"), dict):
                value = value["data"]
            if isinstance(value.get("data"), list):
                return bytes(value["data"])
        if isinstance(value, str):
            try:
                return base64.b64decode(value, validate=True)
            except (ValueError, TypeError):
                return b""
        return b""

    @staticmethod
    def _record_field(record: dict, *names: str):
        """Return the first populated spelling from a HomeBase database row."""
        for name in names:
            value = record.get(name)
            if value not in (None, ""):
                return value
        return None

    async def _download_evidence_image(self, station, file: str, *, event_id: str) -> dict:
        """Serialize Pro control reads; reuse only the exact stored event image."""
        if not str(getattr(station, "model", "")).upper().startswith("T9000"):
            return await station.download_image(file)
        clock = asyncio.get_running_loop().time
        cache = self._pro_image_cache
        key = (station.serial_no, event_id, file)

        def cached():
            now = clock()
            for old_key, (saved, _, _) in list(cache.items()):
                if now - saved >= 60:
                    cache.pop(old_key, None)
            item = cache.get(key)
            return item[1] if item else None

        value = cached()
        if value is not None:
            return value
        try:
            await asyncio.wait_for(self._pro_evidence_lock.acquire(), timeout=8)
        except asyncio.TimeoutError as exc:
            raise RuntimeError("HomeBase Pro is busy; retry the stored image shortly") from exc
        try:
            # A second viewer may have populated the same event while we waited.
            value = cached()
            if value is not None:
                return value
            picture = await station.download_image(file)
            data = self._buffer_bytes(picture.get("data"))
            if not self._valid_snapshot(data):
                raise ValueError("HomeBase returned an invalid stored image")
            size = len(data)
            if size <= 2 * 1024 * 1024:
                while cache and (len(cache) >= 8 or sum(row[2] for row in cache.values()) + size > 8 * 1024 * 1024):
                    cache.pop(next(iter(cache)))
                cache[key] = (clock(), picture, size)
            return picture
        finally:
            self._pro_evidence_lock.release()

    async def evidence_thumbnail(self, event_id: str) -> tuple[bytes, str]:
        """Retrieve an event thumbnail through the authenticated bridge session."""
        source, record = self._evidence(event_id)
        if source == "cloud":
            inline = self._buffer_bytes(record.get("thumb_data"))
            if inline.startswith(b"\xff\xd8\xff"):
                return inline, "image/jpeg"
            if inline.startswith(b"\x89PNG\r\n\x1a\n"):
                return inline, "image/png"
            station_serial = self._record_field(record, "station_sn", "stationSn")
            files = [
                candidate
                for candidate in (
                    self._record_field(record, "snapshot_cloud", "snapshotCloud"),
                    self._record_field(record, "thumb_path", "thumbPath"),
                    self._record_field(record, "thumbnail_path", "thumbnailPath"),
                    self._record_field(record, "cover_path", "coverPath"),
                )
                if candidate
            ]
        elif source == "aic":
            history = record.get("history") if isinstance(record.get("history"), dict) else record
            station_serial = record.get("station_sn") or self._record_field(
                history, "station_sn", "stationSn", "aic_sn", "aicSn"
            )
            # Prefer the exact recording's embedded Pro image, then signed cloud
            # and local paths. A same-camera latest update can be a different event.
            sources = aic_thumbnail_sources(record)
            for item in sources:
                inline = decode_inline_snapshot(item.get("thumb_data"))
                if self._valid_snapshot(inline):
                    mime = "image/png" if inline.startswith(b"\x89PNG") else "image/webp" if inline.startswith(b"RIFF") else "image/jpeg"
                    return inline, mime
            files = []
            for names in (
                ("snapshot_cloud", "snapshotCloud"),
                ("thumb_path", "thumbPath", "thumbnail_path", "thumbnailPath"),
                ("crop_path", "cropPath"),
            ):
                for item in sources:
                    if not isinstance(item, dict):
                        continue
                    candidate = self._record_field(item, *names)
                    if candidate and candidate not in files:
                        files.append(candidate)
            last_error = None
            for candidate in files:
                if isinstance(candidate, str) and candidate.startswith("https://"):
                    try:
                        return await self._download_trusted_eufy_image(candidate)
                    except (ValueError, RuntimeError, aiohttp.ClientError) as exc:
                        last_error = exc
            station = self.stations.get(station_serial)
            if station is not None:
                for candidate in files:
                    if not isinstance(candidate, str) or candidate.startswith("https://"):
                        continue
                    try:
                        picture = await self._download_evidence_image(station, candidate, event_id=event_id)
                        data = self._buffer_bytes(picture.get("data"))
                        if not data:
                            continue
                        image_type = (
                            picture.get("type")
                            if isinstance(picture.get("type"), dict)
                            else {}
                        )
                        return data, image_type.get("mime") or "application/octet-stream"
                    except (ValueError, RuntimeError, WebSocketConnectionException, FailedCommandException) as exc:
                        last_error = exc
            if last_error is not None:
                raise ValueError("HomeBase thumbnail sources were unavailable") from last_error
            raise ValueError("This event has no retrievable HomeBase thumbnail")
        else:
            history = record.get("history") if isinstance(record.get("history"), dict) else record
            station_serial = record.get("station_sn") or self._record_field(
                history, "station_sn", "stationSn"
            )
            files = [
                candidate
                for candidate in (
                    self._record_field(history, "snapshot_cloud", "snapshotCloud"),
                    self._record_field(history, "thumb_path", "thumbPath"),
                    self._record_field(history, "thumbnail_path", "thumbnailPath"),
                    self._record_field(history, "crop_path", "cropPath"),
                )
                if candidate
            ]
        last_error = None
        for file in files:
            if isinstance(file, str) and file.startswith("https://"):
                try:
                    return await self._download_trusted_eufy_image(file)
                except (ValueError, RuntimeError, aiohttp.ClientError) as exc:
                    last_error = exc
        station = self.stations.get(station_serial)
        if station is not None:
            for file in files:
                if not isinstance(file, str) or file.startswith("https://"):
                    continue
                try:
                    picture = await self._download_evidence_image(station, file, event_id=event_id)
                    data = self._buffer_bytes(picture.get("data"))
                    if not data:
                        continue
                    image_type = (
                        picture.get("type")
                        if isinstance(picture.get("type"), dict)
                        else {}
                    )
                    return data, image_type.get("mime") or "application/octet-stream"
                except (ValueError, RuntimeError, WebSocketConnectionException, FailedCommandException) as exc:
                    last_error = exc
        if last_error is not None:
            raise ValueError("HomeBase thumbnail sources were unavailable") from last_error
        raise ValueError("This event has no retrievable HomeBase thumbnail")

    async def _download_trusted_eufy_image(self, source_url: str) -> tuple[bytes, str]:
        """Fetch one bounded signed Eufy image without revealing its URL."""
        parsed = urlparse(source_url)
        hostname = (parsed.hostname or "").lower()
        trusted_suffixes = (
            ".eufylife.com",
            ".eufy.com",
            ".anker.com",
            ".ankercs.com",
            ".amazonaws.com",
            ".cloudfront.net",
        )
        if parsed.scheme != "https" or not any(
            hostname == suffix[1:] or hostname.endswith(suffix)
            for suffix in trusted_suffixes
        ):
            raise ValueError("Eufy did not provide a trusted image host")
        async with self._session.get(
            source_url,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=20),
        ) as response:
            response.raise_for_status()
            if not response.content_type.startswith("image/"):
                raise ValueError("Eufy image endpoint did not return an image")
            if response.content_length and response.content_length > 10 * 1024 * 1024:
                raise ValueError("Eufy image exceeds 10 MB limit")
            data = await response.read()
            if not self._valid_snapshot(data):
                raise ValueError("Eufy image payload is invalid")
            return data, response.content_type or "application/octet-stream"

    async def evidence_ai_image(self, event_id: str, index: int) -> tuple[bytes, str]:
        """Retrieve a face/crop image without disclosing its cloud or disk location."""
        source, record = self._evidence(event_id)
        if source in {"local", "aic"}:
            pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
            if index < 0 or index >= len(pictures) or not isinstance(pictures[index], dict):
                raise ValueError("AI crop does not exist")
            history = record.get("history") if isinstance(record.get("history"), dict) else record
            station_serial = record.get("station_sn") or self._record_field(
                history, "station_sn", "stationSn", "aic_sn", "aicSn"
            )
            file = self._record_field(
                pictures[index], "crop_path", "cropPath", "thumb_path", "thumbPath"
            )
            if isinstance(file, str) and file.startswith("https://"):
                return await self._download_trusted_eufy_image(file)
            station = self.stations.get(station_serial)
            if station is None or not file:
                raise ValueError("AI crop is not retrievable from this HomeBase")
            picture = await self._download_evidence_image(station, file, event_id=event_id)
            data = self._buffer_bytes(picture.get("data"))
            image_type = picture.get("type") if isinstance(picture.get("type"), dict) else {}
            if not data:
                raise ValueError("HomeBase returned an empty AI crop")
            return data, image_type.get("mime") or "application/octet-stream"

        faces = record.get("ai_faces") if isinstance(record.get("ai_faces"), list) else []
        if index < 0 or index >= len(faces) or not isinstance(faces[index], dict):
            raise ValueError("AI face does not exist")
        source_url = faces[index].get("face_url")
        parsed = urlparse(source_url or "")
        hostname = (parsed.hostname or "").lower()
        trusted_suffixes = (".eufylife.com", ".eufy.com", ".anker.com", ".ankercs.com")
        if parsed.scheme != "https" or not any(
            hostname == suffix[1:] or hostname.endswith(suffix)
            for suffix in trusted_suffixes
        ):
            raise ValueError("Eufy did not provide a trusted face-image host")
        async with self._session.get(
            source_url,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=20),
        ) as response:
            response.raise_for_status()
            if not response.content_type.startswith("image/"):
                raise ValueError("Eufy face endpoint did not return an image")
            if response.content_length and response.content_length > 10 * 1024 * 1024:
                raise ValueError("AI face image exceeds 10 MB limit")
            data = await response.read()
            if len(data) > 10 * 1024 * 1024:
                raise ValueError("AI face image exceeds 10 MB limit")
            return data, response.content_type or "application/octet-stream"

    def cached_evidence_video(self, event_id: str) -> bytes:
        """Read remuxed exact-event media without admitting a recording operation."""
        return self._evidence_video_cache[event_id]

    async def evidence_video(self, event_id: str) -> bytes:
        """Download and remux an encrypted HomeBase recording for browser playback."""
        if event_id in self._evidence_video_cache:
            return self._evidence_video_cache[event_id]
        source, record = self._evidence(event_id)
        if source in {"local", "aic"}:
            wrapper = record
            history = record.get("history") if isinstance(record.get("history"), dict) else record
            device_serial = wrapper.get("device_sn") or history.get("device_sn")
            path = history.get("storage_path")
            cipher_id = history.get("cipher_id")
        else:
            device_serial = record.get("device_sn")
            path = record.get("hevc_storage_path") or record.get("storage_path")
            cipher_id = record.get("cipher_id")
        camera = self.devices.get(device_serial)
        station = self.stations.get(camera.properties.get("stationSerialNumber")) if camera else None
        if source == "aic" and station is not None and station.model == "T9000":
            bounds = aic_recording_bounds(history)
            if bounds is None:
                raise ValueError("This stored event lacks finalized, bounded recording metadata")
            # These bounds come from this authenticated retained event, not
            # caller arguments or a guessed filesystem path.
            record_id, duration, frames = bounds
            path = f"pro-recording:{record_id}:{duration}:{frames}"
        if camera is None or not path or not hasattr(camera, "download_recording"):
            raise ValueError("This event has no downloadable HomeBase recording")
        # One Pro playback/control session at a time; request identity comes only
        # from this authenticated event's retained record, never a caller-supplied ID.
        async with self._pro_evidence_lock:
            # A browser and recognition may request the same event together.
            # Keep the cache write in this admission so they share one transfer.
            if event_id in self._evidence_video_cache:
                return self._evidence_video_cache[event_id]
            downloaded = await camera.download_recording(path, cipher_id)
            video = downloaded.get("video", b"")
            if not video:
                raise ValueError("HomeBase returned an empty recording")
            mp4 = await self._remux_recording(
                video, downloaded.get("audio", b""), downloaded.get("metadata", {})
            )
            self._evidence_video_cache[event_id] = mp4
            while len(self._evidence_video_cache) > 4:
                self._evidence_video_cache.pop(next(iter(self._evidence_video_cache)))
            return mp4

    async def evidence_recognition_image(self, event_id: str) -> tuple[bytes, str]:
        """Return the best stored event still without opening a live stream."""
        cached = self._evidence_recognition_image_cache.get(event_id)
        if cached is not None:
            return cached
        thumbnail = b""
        thumbnail_type = "image/jpeg"
        try:
            thumbnail, thumbnail_type = await self.evidence_thumbnail(event_id)
        except (ValueError, RuntimeError, asyncio.TimeoutError):
            pass
        best = (
            (thumbnail, thumbnail_type)
            if self._valid_snapshot(thumbnail)
            else (b"", "image/jpeg")
        )
        width, height = snapshot_dimensions(best[0])
        # A dated HomeBase thumbnail remains the safe fallback. Download the
        # already-recorded clip only when the thumbnail is below recognition
        # quality; this never starts or holds a live camera session.
        # Pro record-ID playback is an explicit experiment until field verified.
        # Recognition may reuse an explicitly fetched cached clip, but must not
        # turn every small Pro thumbnail into a new, unproven control session.
        clip_fallback_allowed = (
            self._evidence_records.get(event_id, {}).get("source") != "aic"
            or event_id in self._evidence_video_cache
        )
        if clip_fallback_allowed and (width * height < 921_600 or width < 1280):
            try:
                video = await self.evidence_video(event_id)
                frame = await self._recording_still(video)
                frame_width, frame_height = snapshot_dimensions(frame)
                if frame_width * frame_height > width * height:
                    best = (frame, "image/jpeg")
            except (ValueError, RuntimeError, asyncio.TimeoutError):
                pass
        if not self._valid_snapshot(best[0]):
            raise ValueError("This event has no usable stored recognition image")
        self._evidence_recognition_image_cache[event_id] = best
        while len(self._evidence_recognition_image_cache) > 8:
            self._evidence_recognition_image_cache.pop(
                next(iter(self._evidence_recognition_image_cache))
            )
        return best

    async def _recording_still(self, mp4: bytes) -> bytes:
        """Extract a high-quality still from a stored HomeBase recording."""
        ffmpeg = await asyncio.to_thread(shutil.which, "ffmpeg")
        if ffmpeg is None:
            raise RuntimeError("Home Assistant ffmpeg is unavailable")
        directory = await asyncio.to_thread(
            tempfile.mkdtemp,
            prefix="baiamonte-eufy-still-",
            dir=self.hass.config.path(".storage"),
        )
        input_file = os.path.join(directory, "recording.mp4")
        output_file = os.path.join(directory, "recognition.jpg")
        try:
            await asyncio.to_thread(self._write_bytes, input_file, mp4)
            process = await asyncio.create_subprocess_exec(
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                "1",
                "-i",
                input_file,
                "-frames:v",
                "1",
                "-q:v",
                "2",
                output_file,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            _, stderr = await process.communicate()
            if process.returncode != 0:
                detail = stderr.decode(errors="replace")[-300:]
                raise RuntimeError(
                    f"ffmpeg could not extract a recognition still: {detail}"
                )
            return await asyncio.to_thread(self._read_bytes, output_file)
        finally:
            await asyncio.to_thread(shutil.rmtree, directory, True)

    async def _remux_recording(self, video: bytes, audio: bytes, metadata: dict) -> bytes:
        """Put the bridge's elementary streams into a browser-compatible MP4 container."""
        ffmpeg = await asyncio.to_thread(shutil.which, "ffmpeg")
        if ffmpeg is None:
            raise RuntimeError("Home Assistant ffmpeg is unavailable")
        codec = str(metadata.get("videoCodec") or "H264").upper()
        video_format = "hevc" if codec in {"H265", "HEVC"} else "h264"
        fps = str(max(1, min(int(metadata.get("videoFPS") or 15), 120)))
        audio_codec = str(metadata.get("audioCodec") or "").upper()
        directory = await asyncio.to_thread(
            tempfile.mkdtemp, prefix="baiamonte-eufy-", dir=self.hass.config.path(".storage")
        )
        video_file = os.path.join(directory, f"video.{video_format}")
        audio_file = os.path.join(directory, "audio.aac")
        output_file = os.path.join(directory, "recording.mp4")
        try:
            await asyncio.to_thread(self._write_bytes, video_file, video)
            command = [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                video_format,
                "-r",
                fps,
                "-i",
                video_file,
            ]
            if audio and audio_codec == "AAC":
                await asyncio.to_thread(self._write_bytes, audio_file, audio)
                command.extend(["-f", "aac", "-i", audio_file, "-c:a", "copy"])
            command.extend(["-c:v", "copy"])
            if video_format == "hevc":
                command.extend(["-tag:v", "hvc1"])
            command.extend(["-movflags", "+faststart", output_file])
            process = await asyncio.create_subprocess_exec(
                *command, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE
            )
            try:
                _, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
            except BaseException:
                if process.returncode is None:
                    process.kill()
                    await process.communicate()
                raise
            if process.returncode != 0:
                detail = stderr.decode(errors="replace")[-300:]
                raise RuntimeError(f"ffmpeg could not remux this recording: {detail}")
            return await asyncio.to_thread(self._read_bytes, output_file)
        finally:
            await asyncio.to_thread(shutil.rmtree, directory, True)

    @staticmethod
    def _write_bytes(path: str, value: bytes) -> None:
        with open(path, "wb") as stream:
            stream.write(value)

    @staticmethod
    def _read_bytes(path: str) -> bytes:
        with open(path, "rb") as stream:
            return stream.read()

    async def refresh_homebase_storage(self, station_serial: str = "") -> dict:
        """Request fresh read-only storage telemetry from compatible HomeBases."""
        refreshed = []
        for station in self.stations.values():
            if station_serial and station.serial_no != station_serial:
                continue
            # 1307 is verified for S380 only; Pro uses its separate RTC protocol.
            if station.model != "T8030":
                continue
            await self._api.get_storage_info(station.serial_no)
            refreshed.append(station.model)
        return {"requested": len(refreshed), "models": sorted(set(refreshed))}

    async def _update_local(self):
        try:
            _LOGGER.debug("coordinator - start update_local")
            # The bridge websocket is event-driven. A full account ``poll_refresh``
            # fans thousands of device/property events into Home Assistant at once
            # on this estate and can block Core long enough for app websocket PONGs
            # to expire. Keep the scheduled coordinator update to a cheap bridge
            # health read; commands that need an explicit refresh still request it
            # at the product/API layer.
            await self._refresh_bridge_status()
            _LOGGER.debug("coordinator - complete update_local")
            return self.data
        except WebSocketConnectionException as exc:
            raise UpdateFailed(f"Error communicating with Add-on: {exc}") from exc

    async def disconnect(self):
        """disconnect from api"""
        self._snapshot_maintenance_unloading = True
        await self._saved_event_refresh.close()
        if self._inventory_recovery_task is not None:
            self._inventory_recovery_task.cancel()
            await asyncio.gather(self._inventory_recovery_task, return_exceptions=True)
            self._inventory_recovery_task = None
        for device, listener in self._person_recovery_listeners:
            device.remove_state_update_listener(listener)
        self._person_recovery_listeners.clear()
        for handle in self._person_recovery_resets:
            handle.cancel()
        self._person_recovery_resets.clear()
        if self._person_recovery_task is not None:
            self._person_recovery_task.cancel()
            await asyncio.gather(self._person_recovery_task, return_exceptions=True)
            self._person_recovery_task = None
        self._person_recovery_pending.clear()
        if self._listener_flush_handle is not None:
            self._listener_flush_handle.cancel()
            self._listener_flush_handle = None
        if self._daily_snapshot_unsub is not None:
            self._daily_snapshot_unsub()
            self._daily_snapshot_unsub = None
        if self._daily_snapshot_task is not None:
            self._daily_snapshot_task.cancel()
            await asyncio.gather(self._daily_snapshot_task, return_exceptions=True)
            self._daily_snapshot_task = None
        if self._snapshot_cache_task is not None:
            await asyncio.gather(self._snapshot_cache_task, return_exceptions=True)
            self._snapshot_cache_task = None
        await self._api.disconnect()
        self._api = None
        await self.async_shutdown()

    async def _refresh_bridge_status(self) -> None:
        """Read the bridge's redacted health and Mega catalog summary."""
        url = f"http://{self.config.host}:{self.config.dashboard_port}/api/status"
        try:
            async with self._session.get(
                url, timeout=aiohttp.ClientTimeout(total=20)
            ) as response:
                response.raise_for_status()
                self.data["bridge"] = await response.json()
                self.last_bridge_error = None
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as exc:
            self.last_bridge_error = type(exc).__name__
            _LOGGER.debug(
                "Bridge dashboard diagnostics are unavailable: %s", type(exc).__name__
            )

    async def _async_reload(self, _):
        await asyncio.sleep(5)
        try:
            await self.hass.config_entries.async_reload(self.config.entry.entry_id)
        finally:
            self._reload_pending = False

    def _on_error(self, error):
        """raise notification on frontend when exception happens"""
        if self._reload_pending:
            return
        self._reload_pending = True
        async_create(
            self.hass,
            "Connection to Baiamonte eufy Bridge was interrupted; reconnecting in the background.",
            title="Baiamonte Eufy Security",
            notification_id="baiamonte_eufy_bridge_connection_error",
        )
        self.hass.bus.async_listen_once(DISCONNECTED, self._async_reload)
        self.hass.bus.async_fire(DISCONNECTED, None)

    @property
    def available(self) -> bool:
        return self._api is not None and self._api.available
