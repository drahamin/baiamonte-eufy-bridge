"""Bounded, owner-scoped native C31 live diagnostics."""

import asyncio
import re
from time import monotonic
from uuid import uuid4

_SERIAL = re.compile(r"T817L[A-Z0-9]{8,20}")
_REPLY_SECONDS = 5
_START_SECONDS = 17  # Covers the bridge's bounded HomeBase index handoff.
_MEDIA_SECONDS = 32
_RETIRE_SECONDS = 5
_MAX_MESSAGE_BYTES = 16 * 1024 * 1024


class _ProbeError(Exception):
    """A fixed diagnostic stage result, safe to report."""


class _BridgeRejected(_ProbeError):
    """A correlated bridge rejection, with no recording lease acquired."""


class _ProbeSocket:
    """Track one diagnostic client and discard all media after counting it."""

    def __init__(self, socket, serial, report, started_at):
        self.socket = socket
        self.serial = serial
        self.report = report
        self.started_at = started_at

    async def receive(self):
        message = await self.socket.receive_json()
        if not isinstance(message, dict):
            raise _ProbeError("invalid_reply")
        event = message.get("event")
        if (
            message.get("type") == "event"
            and isinstance(event, dict)
            and event.get("source") == "device"
            and event.get("serialNumber") == self.serial
            and event.get("event") == "livestream video data"
        ):
            buffer = event.get("buffer")
            data = buffer.get("data") if isinstance(buffer, dict) else None
            if isinstance(data, list) and data:
                self.report.setdefault(
                    "first_video_ms", round((monotonic() - self.started_at) * 1000)
                )
                self.report["video_packets"] += 1
                self.report["video_bytes"] += len(data)
        return message

    async def command(self, command, *, timeout=_REPLY_SECONDS, **fields):
        request_id = uuid4().hex
        async with asyncio.timeout(timeout):
            await self.socket.send_json(
                {"messageId": request_id, "command": command, **fields}
            )
            while True:
                reply = await self.receive()
                if reply.get("type") != "result" or reply.get("messageId") != request_id:
                    continue
                if reply.get("success") is not True:
                    code = reply.get("errorCode")
                    raise _BridgeRejected(
                        "busy" if code in ("device_livestream_already_running", "station_busy")
                        else "bridge_rejected"
                    )
                result = reply.get("result")
                if not isinstance(result, dict):
                    raise _ProbeError("invalid_reply")
                return result

    async def idle(self):
        result = await self.command("device.is_livestreaming", serialNumber=self.serial)
        if (
            result.get("serialNumber") != self.serial
            or type(result.get("livestreaming")) is not bool
        ):
            raise _ProbeError("unverified_stream_state")
        return not result["livestreaming"]


async def _open_socket(session, port):
    async with asyncio.timeout(_REPLY_SECONDS):
        return await session.ws_connect(
            f"ws://127.0.0.1:{port}", compress=0, max_msg_size=_MAX_MESSAGE_BYTES
        )


async def _close_socket(socket):
    try:
        async with asyncio.timeout(_REPLY_SECONDS):
            return bool(await socket.close()) or socket.closed
    except Exception:
        return False


async def _verify_idle(session, port, serial, report, started_at):
    socket = await _open_socket(session, port)
    try:
        probe = _ProbeSocket(socket, serial, report, started_at)
        await probe.command("set_api_schema", schemaVersion=21)
        deadline = monotonic() + _RETIRE_SECONDS
        while True:
            if await probe.idle():
                return True
            remaining = deadline - monotonic()
            if remaining <= 0:
                return False
            await asyncio.sleep(min(0.25, remaining))
    finally:
        await _close_socket(socket)


async def observe_c31_live(session, port, serial):
    """Run one exclusive preview, release its owner, and recheck device state."""
    started_at = monotonic()
    report = {"video_packets": 0, "video_bytes": 0}
    phase = "connect"
    socket = None
    start_dispatched = False
    try:
        socket = await _open_socket(session, port)
        probe = _ProbeSocket(socket, serial, report, started_at)
        phase = "capability"
        await probe.command("set_api_schema", schemaVersion=21)
        inventory = await probe.command("start_listening")
        state = inventory.get("state")
        capabilities = state.get("capabilities") if isinstance(state, dict) else None
        if not isinstance(capabilities, dict) or capabilities.get("exclusiveLivestream") is not True:
            raise _ProbeError("exclusive_start_unsupported")
        phase = "preflight"
        if not await probe.idle():
            raise _ProbeError("busy")
        phase = "start"
        start_dispatched = True
        try:
            reply = await probe.command(
                "device.start_livestream", timeout=_START_SECONDS,
                serialNumber=serial, exclusive=True,
            )
        except _BridgeRejected:
            start_dispatched = False
            raise
        if reply.get("async") is not True:
            raise _ProbeError("start_unconfirmed")
        report["start_ack_ms"] = round((monotonic() - started_at) * 1000)
        phase = "media"
        async with asyncio.timeout(_MEDIA_SECONDS):
            while report["video_packets"] < 2:
                await probe.receive()
        report["status"] = "video_received"
    except _ProbeError as error:
        report.update(status=str(error), phase=phase)
    except TimeoutError:
        report.update(status="timeout", phase=phase)
    except Exception:
        report.update(status="bridge_unavailable", phase=phase)
    finally:
        if socket is not None:
            if start_dispatched:
                try:
                    await probe.command("device.stop_livestream", serialNumber=serial)
                    report["stop_acknowledged"] = True
                except Exception:
                    report["stop_acknowledged"] = False
            report["socket_closed"] = await _close_socket(socket)
        if start_dispatched:
            try:
                report["idle_after_close"] = await _verify_idle(
                    session, port, serial, {"video_packets": 0, "video_bytes": 0}, started_at
                )
            except Exception:
                report["idle_after_close"] = None
    report["elapsed_ms"] = round((monotonic() - started_at) * 1000)
    return report


def configured_c31(coordinator, requested_serial):
    """Validate a single local camera and its existing inventory binding."""
    config = coordinator.config
    serial = config.live_diagnostic_camera
    if requested_serial != serial or not _SERIAL.fullmatch(serial):
        raise ValueError("Camera is not enabled for live diagnostics")
    if config.host != "127.0.0.1":
        raise ValueError("Live diagnostics require a loopback bridge")
    device = coordinator.devices.get(serial)
    if not device or device.model != "T817L":
        raise ValueError("Configured C31 camera was not found")
    station = coordinator.stations.get(device.properties.get("stationSerialNumber"))
    if not station or station.model != "T9000":
        raise ValueError("Configured camera is not attached to HomeBase Pro")
    return serial
