"""Authenticated HomeBase evidence media endpoints."""

from __future__ import annotations

import asyncio
import base64
import re
import stat
from pathlib import Path
from contextlib import suppress

import aiohttp
from aiohttp import web
from homeassistant.components.camera import get_camera_from_entity_id
from homeassistant.components.http import KEY_HASS, KEY_HASS_USER, HomeAssistantView
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

from .eufy_security_api.exceptions import FailedCommandException, WebSocketConnectionException
from .eufy_security_api.owned_preview import BOUNDARY, OUTPUT_CHUNK_BYTES, open_owned_mjpeg
from .eufy_security_api.product import GuestCamera


def bridge_media_error(error):
    """Give expected bridge failures explicit HTTP outcomes without leaking payloads."""
    if isinstance(error, FailedCommandException):
        code = error.error_code
        if code == "station_busy":
            return web.HTTPConflict(text="HomeBase is busy; retry shortly", headers={"Retry-After": "5"})
        if code in {"station_not_connected", "station_connection_timeout"}:
            return web.HTTPServiceUnavailable(text="HomeBase is currently unreachable", headers={"Retry-After": "30"})
        if code == "device_not_supported":
            return web.HTTPBadRequest(text="HomeBase does not support this media request")
        return web.HTTPBadGateway(text="HomeBase media request failed")
    return web.HTTPServiceUnavailable(text="Security bridge is currently unavailable", headers={"Retry-After": "30"})


def guest_saved_clips(request: web.Request, coordinator_getter) -> dict[str, str]:
    user = request.get(KEY_HASS_USER)
    if user is None or not user.is_admin:
        raise web.HTTPForbidden()
    coordinator = coordinator_getter(request.app[KEY_HASS])
    return {clip_id: captured_at for device in coordinator.devices.values()
            if isinstance(device, GuestCamera) and not device.retired
            for clip_id, captured_at in device.saved_clips.items()}


class GuestSavedClipsView(HomeAssistantView):
    """List already archived Guest clips for an administrator."""

    url = "/api/baiamonte_eufy/guest_recordings"
    name = "api:baiamonte_eufy:guest_recordings:list"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request) -> web.Response:
        clips = guest_saved_clips(request, self._coordinator_getter)
        recordings = [
            {"url": f"{self.url}/{clip_id}", "event_time": captured_at}
            for clip_id, captured_at in sorted(clips.items(), key=lambda item: item[1], reverse=True)
        ]
        return web.json_response({"recordings": recordings}, headers={"Cache-Control": "private, no-store"})


class GuestSavedClipView(HomeAssistantView):
    """Serve an archived clip of a currently registered Guest camera."""

    url = "/api/baiamonte_eufy/guest_recordings/{clip_id}"
    name = "api:baiamonte_eufy:guest_recordings:clip"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request, clip_id: str) -> web.StreamResponse:
        clips = guest_saved_clips(request, self._coordinator_getter)
        if not re.fullmatch(r"[a-f0-9]{64}", clip_id) or clip_id not in clips:
            raise web.HTTPNotFound()
        hass = request.app[KEY_HASS]
        clip = Path("/share/baiamonte-eufy/guest-archive") / f"{clip_id}.mp4"
        try:
            info = await hass.async_add_executor_job(clip.lstat)
        except OSError:
            raise web.HTTPNotFound() from None
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 52 * 1024 * 1024:
            raise web.HTTPNotFound()
        return web.FileResponse(clip, headers={"Content-Type": "video/mp4", "Cache-Control": "private, no-store"})


class EvidenceThumbnailView(HomeAssistantView):
    """Serve an indexed HomeBase thumbnail to authenticated HA users."""

    url = "/api/baiamonte_eufy/evidence/{event_id}/thumbnail"
    name = "api:baiamonte_eufy:evidence:thumbnail"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request, event_id: str) -> web.Response:
        try:
            content, content_type = await self._coordinator_getter(
                request.app[KEY_HASS]
            ).evidence_thumbnail(event_id)
        except KeyError as exc:
            raise web.HTTPNotFound(text="Search for the event again") from exc
        except (FailedCommandException, WebSocketConnectionException) as exc:
            raise bridge_media_error(exc) from exc
        except (ValueError, RuntimeError, asyncio.TimeoutError) as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        return web.Response(
            body=content,
            content_type=content_type,
            headers={"Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff"},
        )


class EvidenceVideoView(HomeAssistantView):
    """Serve a remuxed HomeBase recording to authenticated HA users."""

    url = "/api/baiamonte_eufy/evidence/{event_id}/video"
    name = "api:baiamonte_eufy:evidence:video"
    requires_auth = True
    cache_only = False

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request, event_id: str) -> web.Response:
        if "cache_only" in request.query:
            raise web.HTTPBadRequest(text="Use the cached video route for retained video")
        coordinator = self._coordinator_getter(request.app[KEY_HASS])
        try:
            if self.cache_only:
                content = coordinator.cached_evidence_video(event_id)
            else:
                content = await coordinator.evidence_video(event_id)
        except KeyError as exc:
            message = "No validated saved clip is cached" if self.cache_only else "Search for the event again"
            raise web.HTTPNotFound(text=message) from exc
        except (FailedCommandException, WebSocketConnectionException) as exc:
            raise bridge_media_error(exc) from exc
        except RuntimeError as exc:
            raise web.HTTPConflict(text=str(exc)) from exc
        except (ValueError, asyncio.TimeoutError) as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        headers = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-store" if self.cache_only else "private, max-age=300",
            "Content-Disposition": 'inline; filename="eufy-event.mp4"',
            "X-Content-Type-Options": "nosniff",
        }
        range_header = request.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            try:
                start_text, end_text = range_header[6:].split("-", 1)
                start = int(start_text) if start_text else 0
                end = int(end_text) if end_text else len(content) - 1
                if start < 0 or end < start or start >= len(content):
                    raise ValueError
                end = min(end, len(content) - 1)
            except ValueError as exc:
                raise web.HTTPRequestRangeNotSatisfiable() from exc
            headers["Content-Range"] = f"bytes {start}-{end}/{len(content)}"
            return web.Response(
                body=content[start : end + 1],
                status=206,
                content_type="video/mp4",
                headers=headers,
            )
        return web.Response(body=content, content_type="video/mp4", headers=headers)


class EvidenceCachedVideoView(EvidenceVideoView):
    """Serve only already validated media, including when other callers miss the cache."""

    url = "/api/baiamonte_eufy/evidence/{event_id}/video/cached"
    name = "api:baiamonte_eufy:evidence:cached_video"
    cache_only = True


class EvidenceRecognitionImageView(HomeAssistantView):
    """Serve the best stored HomeBase image for bounded recognition work."""

    url = "/api/baiamonte_eufy/evidence/{event_id}/recognition-image"
    name = "api:baiamonte_eufy:evidence:recognition-image"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request, event_id: str) -> web.Response:
        try:
            content, content_type = await self._coordinator_getter(
                request.app[KEY_HASS]
            ).evidence_recognition_image(event_id)
        except KeyError as exc:
            raise web.HTTPNotFound(text="Search for the event again") from exc
        except (FailedCommandException, WebSocketConnectionException) as exc:
            raise bridge_media_error(exc) from exc
        except (ValueError, RuntimeError, asyncio.TimeoutError) as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        return web.Response(
            body=content,
            content_type=content_type,
            headers={
                "Cache-Control": "private, max-age=300",
                "X-Content-Type-Options": "nosniff",
            },
        )


class EvidenceAIImageView(HomeAssistantView):
    """Serve a proxied AI face/crop image to authenticated HA users."""

    url = "/api/baiamonte_eufy/evidence/{event_id}/ai/{index}"
    name = "api:baiamonte_eufy:evidence:ai-image"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(
        self, request: web.Request, event_id: str, index: str
    ) -> web.Response:
        try:
            content, content_type = await self._coordinator_getter(
                request.app[KEY_HASS]
            ).evidence_ai_image(event_id, int(index))
        except KeyError as exc:
            raise web.HTTPNotFound(text="Search for the event again") from exc
        except (FailedCommandException, WebSocketConnectionException) as exc:
            raise bridge_media_error(exc) from exc
        except (
            ValueError,
            RuntimeError,
            aiohttp.ClientError,
            asyncio.TimeoutError,
        ) as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        return web.Response(
            body=content,
            content_type=content_type,
            headers={
                "Cache-Control": "private, max-age=300",
                "X-Content-Type-Options": "nosniff",
            },
        )


class EventWorkerDiagnosticsView(HomeAssistantView):
    """Report local event-worker health without opening camera or Pro sessions."""

    url = "/api/baiamonte_eufy/diagnostics/events"
    name = "api:baiamonte_eufy:diagnostics:events"
    requires_auth = True

    def __init__(self, coordinator_getter):
        self._coordinator_getter = coordinator_getter

    async def get(self, request):
        coordinator = self._coordinator_getter(request.app[KEY_HASS])
        client = getattr(getattr(coordinator, "_api", None), "_client", None)
        worker = getattr(client, "event_task", None)
        return web.json_response({
            "connected": bool(getattr(client, "available", False)),
            "worker_active": worker is not None and not worker.done(),
            "skipped_invalid_events": getattr(client, "_event_errors", 0),
            "pending_events": len(getattr(client, "_pending_events", {})),
            "discovery_recovery": dict(getattr(getattr(coordinator, "_api", None), "inventory_diagnostics", {})),
            "connection_reasons": {
                reason: sum(getattr(product, "connection_reason", None) == reason for product in getattr(coordinator, "stations", {}).values())
                for reason in ("connected", "peer-closed", "timed-out", "local", "idle-sleep", "socket-closed")
            },
        }, headers={"Cache-Control": "no-store"})


class SnapshotRefreshDiagnosticsView(HomeAssistantView):
    """Run one authenticated, non-live snapshot-index refresh and report totals."""

    url = "/api/baiamonte_eufy/diagnostics/snapshot-refresh"
    name = "api:baiamonte_eufy:diagnostics:snapshot-refresh"
    requires_auth = True

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request) -> web.Response:
        try:
            result = await self._coordinator_getter(
                request.app[KEY_HASS]
            ).refresh_latest_snapshots()
        except (RuntimeError, asyncio.TimeoutError) as exc:
            raise web.HTTPConflict(text=type(exc).__name__) from exc
        return web.json_response(
            {
                "updated": int(result.get("updated", 0)),
                "indexed_events": int(result.get("indexed_events", 0)),
                "unchanged": int(result.get("unchanged", 0)),
                "thumbnail_failures": int(result.get("thumbnail_failures", 0)),
                "matched_by_serial": int(result.get("matched_by_serial", 0)),
                "deferred": bool(result.get("deferred", False)),
                "warnings": list(result.get("warnings", []))[:16],
                "live_streams_started": 0,
            },
            headers={"Cache-Control": "no-store"},
        )


class OwnedPreviewView(HomeAssistantView):
    """Stream an existing owned preview through the Supervisor SSE proxy."""

    url = "/api/eufy_security/owned_preview/{entity_id}"
    name = "api:eufy_security:owned_preview"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.StreamResponse:
        from .camera import EufySecurityCamera

        user = request.get(KEY_HASS_USER)
        if user is None or not user.is_admin:
            raise web.HTTPForbidden()
        attempt = request.query.get("attempt_id", "")
        if re.fullmatch(r"[0-9a-f]{32}", attempt) is None:
            raise web.HTTPBadRequest(text="Invalid preview request ID")
        try:
            entity = get_camera_from_entity_id(request.app[KEY_HASS], entity_id)
        except HomeAssistantError as exc:
            raise web.HTTPNotFound() from exc
        if not isinstance(entity, EufySecurityCamera):
            raise web.HTTPNotFound()
        identity = (user.id, attempt)

        def is_owner():
            owner = entity._current_owned_preview()
            return owner is not None and owner[0] == identity and entity.is_streaming

        if not is_owner():
            raise web.HTTPConflict(text="No active owned preview")
        if entity._active_proxy_viewers:
            raise web.HTTPConflict(text="Owned preview already has a viewer")
        source = entity.product.owned_preview_input(attempt)
        if source is None or source.closed:
            raise web.HTTPConflict(text="Owned camera relay is unavailable")
        entity._active_proxy_viewers += 1
        response = web.StreamResponse(headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        })

        def owns_source():
            return is_owner() and not source.closed and entity.product.owned_preview_input(attempt) is source

        try:
            async with asyncio.timeout(15) as first_frame:
                async with open_owned_mjpeg(entity.ffmpeg.binary, source) as reader:
                    # The local encoder uses an explicit boundary. Check the actual pipe.
                    delimiter = f"--{BOUNDARY}\r\n".encode()
                    chunk = await reader.readexactly(len(delimiter))
                    if chunk != delimiter or not owns_source():
                        raise web.HTTPBadGateway(text="Owned camera relay returned no multipart video")
                    await response.prepare(request)
                    if not owns_source():
                        return response
                    await response.write(f"event: boundary\ndata: {BOUNDARY}\n\n".encode())
                    first_frame.reschedule(None)
                    forwarded = 0
                    async with asyncio.timeout(90):
                        while chunk and owns_source():
                            forwarded += len(chunk)
                            if forwarded > 64 * 1024 * 1024:
                                break
                            await response.write(b"data: " + base64.b64encode(chunk) + b"\n\n")
                            if not owns_source():
                                break
                            chunk = await asyncio.wait_for(reader.read(OUTPUT_CHUNK_BYTES), timeout=8)
        except TimeoutError as exc:
            if not response.prepared:
                raise web.HTTPGatewayTimeout(text="Owned camera relay did not deliver video") from exc
        except (OSError, ValueError, asyncio.IncompleteReadError) as exc:
            if not response.prepared:
                raise web.HTTPBadGateway(text="Owned camera encoder was unavailable") from exc
        finally:
            try:
                with suppress(FailedCommandException, WebSocketConnectionException, TimeoutError):
                    await entity._stop_owned_preview(user.id, attempt)
            finally:
                entity._active_proxy_viewers -= 1
        return response


def register_evidence_views(hass: HomeAssistant, coordinator_getter) -> None:
    """Register the protected media routes once."""
    hass.http.register_view(OwnedPreviewView())
    hass.http.register_view(GuestSavedClipsView(coordinator_getter))
    hass.http.register_view(GuestSavedClipView(coordinator_getter))
    hass.http.register_view(EvidenceThumbnailView(coordinator_getter))
    hass.http.register_view(EvidenceVideoView(coordinator_getter))
    hass.http.register_view(EvidenceCachedVideoView(coordinator_getter))
    hass.http.register_view(EvidenceRecognitionImageView(coordinator_getter))
    hass.http.register_view(EvidenceAIImageView(coordinator_getter))
    hass.http.register_view(SnapshotRefreshDiagnosticsView(coordinator_getter))
    hass.http.register_view(EventWorkerDiagnosticsView(coordinator_getter))
