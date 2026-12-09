"""Authenticated HomeBase evidence media endpoints."""

from __future__ import annotations

import asyncio

import aiohttp
from aiohttp import web
from homeassistant.components.http import KEY_HASS, HomeAssistantView
from homeassistant.core import HomeAssistant

from .eufy_security_api.exceptions import FailedCommandException, WebSocketConnectionException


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

    def __init__(self, coordinator_getter) -> None:
        self._coordinator_getter = coordinator_getter

    async def get(self, request: web.Request, event_id: str) -> web.Response:
        try:
            content = await self._coordinator_getter(
                request.app[KEY_HASS]
            ).evidence_video(event_id)
        except KeyError as exc:
            raise web.HTTPNotFound(text="Search for the event again") from exc
        except (FailedCommandException, WebSocketConnectionException) as exc:
            raise bridge_media_error(exc) from exc
        except RuntimeError as exc:
            raise web.HTTPConflict(text=str(exc)) from exc
        except (ValueError, asyncio.TimeoutError) as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        headers = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=300",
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


def register_evidence_views(hass: HomeAssistant, coordinator_getter) -> None:
    """Register the protected media routes once."""
    hass.http.register_view(EvidenceThumbnailView(coordinator_getter))
    hass.http.register_view(EvidenceVideoView(coordinator_getter))
    hass.http.register_view(EvidenceRecognitionImageView(coordinator_getter))
    hass.http.register_view(EvidenceAIImageView(coordinator_getter))
    hass.http.register_view(SnapshotRefreshDiagnosticsView(coordinator_getter))
    hass.http.register_view(EventWorkerDiagnosticsView(coordinator_getter))
