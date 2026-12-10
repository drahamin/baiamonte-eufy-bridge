"""Prove the private preview acquires and releases only its own bridge client."""

import ast
import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

ROOT = Path(__file__).resolve().parents[1]
COMPONENT = ROOT / "custom_components/eufy_security"
SPEC = importlib.util.spec_from_file_location("live_diagnostic", COMPONENT / "live_diagnostic.py")
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)
SERIAL = "T817LSYNTHETIC01"


class ScriptedSocket:
    def __init__(self, mode, label, calls):
        self.mode = mode
        self.label = label
        self.calls = calls
        self.messages = asyncio.Queue()
        self.closed = False

    async def send_json(self, request):
        command = request["command"]
        self.calls.append((self.label, command, request))
        result = {}
        if command == "start_listening":
            result = {"state": {"capabilities": {"exclusiveLivestream": self.mode != "old_bridge"}}}
        elif command == "device.is_livestreaming":
            active = self.mode in ("busy", "another_viewer") and (
                self.mode == "busy" or self.label == "observer"
            )
            if self.mode == "retiring" and self.label == "observer":
                active = sum(command == "device.is_livestreaming" and label == "observer"
                             for label, command, _ in self.calls) == 1
            result = {"serialNumber": SERIAL, "livestreaming": active}
        elif command == "device.start_livestream":
            assert request["exclusive"] is True
            if self.mode == "lost_reply":
                return
            if self.mode == "deferred_busy":
                await self.messages.put({
                    "type": "result", "messageId": request["messageId"], "success": False,
                    "errorCode": "device_livestream_already_running",
                })
                return
            for serial, buffer in (
                ("other-camera", [1, 2, 3, 4]),
                (SERIAL, [1, 2]),
                (SERIAL, []),
                (SERIAL, [3]),
            ):
                await self.messages.put({
                    "type": "event",
                    "event": {"source": "device", "event": "livestream video data",
                              "serialNumber": serial, "buffer": {"data": buffer}},
                })
            result = {"async": True}
        await self.messages.put({
            "type": "result", "messageId": request["messageId"], "success": True, "result": result,
        })

    async def receive_json(self):
        return await self.messages.get()

    async def close(self):
        self.closed = True
        self.calls.append((self.label, "close", {}))
        return True


class ScriptedSession:
    def __init__(self, mode):
        self.mode = mode
        self.calls = []
        self.sockets = []

    async def ws_connect(self, url, **kwargs):
        assert url == "ws://127.0.0.1:3000"
        label = "observer" if self.sockets else "owner"
        sock = ScriptedSocket(self.mode, label, self.calls)
        self.sockets.append(sock)
        return sock


def run(mode):
    async def exercise():
        session = ScriptedSession(mode)
        report = await PROBE.observe_c31_live(session, 3000, SERIAL)
        return session, report
    return asyncio.run(exercise())


def test_video_counts_only_exact_device_and_verifies_idle_after_owner_close():
    session, report = run("success")
    assert report["status"] == "video_received"
    assert report["video_packets"] == 2 and report["video_bytes"] == 3
    assert report["stop_acknowledged"] and report["socket_closed"] and report["idle_after_close"]
    assert SERIAL not in str(report)
    steps = [(label, command) for label, command, _ in session.calls]
    assert steps.count(("owner", "device.start_livestream")) == 1
    assert steps.count(("owner", "device.stop_livestream")) == 1
    assert ("observer", "device.stop_livestream") not in steps
    assert steps.index(("owner", "close")) < steps.index(("observer", "device.is_livestreaming"))


@pytest.mark.parametrize("mode,status", [
    ("old_bridge", "exclusive_start_unsupported"), ("busy", "busy"),
    ("deferred_busy", "busy"),
])
def test_busy_or_unsupported_bridge_does_not_take_viewer_ownership(mode, status):
    session, report = run(mode)
    assert report["status"] == status
    commands = [command for _, command, _ in session.calls]
    assert ("device.start_livestream" in commands) == (mode == "deferred_busy")
    assert "device.stop_livestream" not in commands
    assert len(session.sockets) == 1 and session.sockets[0].closed


def test_lost_start_reply_releases_only_the_dedicated_socket(monkeypatch):
    monkeypatch.setattr(PROBE, "_START_SECONDS", 0.01)
    session, report = run("lost_reply")
    assert report["status"] == "timeout" and report["phase"] == "start"
    assert report["stop_acknowledged"] and report["idle_after_close"]
    assert [(label, command) for label, command, _ in session.calls].count(
        ("owner", "device.stop_livestream")) == 1


def test_stop_checks_idle_after_the_bridge_finishes_releasing_the_worker():
    session, report = run("retiring")
    assert report["status"] == "video_received"
    assert report["idle_after_close"]
    assert sum(label == "observer" and command == "device.is_livestreaming"
               for label, command, _ in session.calls) == 2


def test_existing_later_viewer_is_reported_not_stopped(monkeypatch):
    monkeypatch.setattr(PROBE, "_RETIRE_SECONDS", 0.02)
    session, report = run("another_viewer")
    assert report["status"] == "video_received"
    assert report["idle_after_close"] is False
    assert all(label == "owner" for label, command, _ in session.calls
               if command == "device.stop_livestream")


def test_cancellation_performs_owner_cleanup():
    async def exercise():
        session = ScriptedSession("lost_reply")
        task = asyncio.create_task(PROBE.observe_c31_live(session, 3000, SERIAL))
        async with asyncio.timeout(1):
            while not any(cmd == "device.start_livestream" for _, cmd, _ in session.calls):
                await asyncio.sleep(0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert all(sock.closed for sock in session.sockets)
        assert ("owner", "device.stop_livestream") in [
            (label, cmd) for label, cmd, _ in session.calls
        ]
    asyncio.run(exercise())


@pytest.mark.parametrize("allowed,requested,host,hub", [
    ("", SERIAL, "127.0.0.1", "T9000"),
    (SERIAL, "T817LSYNTHETIC02", "127.0.0.1", "T9000"),
    (SERIAL, SERIAL, "camera.invalid", "T9000"),
    (SERIAL, SERIAL, "127.0.0.1", "T8030"),
])
def test_allowlist_loopback_and_homebase_binding(allowed, requested, host, hub):
    co = SimpleNamespace(
        config=SimpleNamespace(live_diagnostic_camera=allowed, host=host),
        devices={SERIAL: SimpleNamespace(model="T817L", properties={"stationSerialNumber": "hub"})},
        stations={"hub": SimpleNamespace(model=hub)},
    )
    with pytest.raises(ValueError):
        PROBE.configured_c31(co, requested)


def test_action_authorizes_admin_before_resolving_coordinator():
    class Unauthorized(Exception):
        pass

    tree = ast.parse((COMPONENT / "__init__.py").read_text())
    names = {"_require_admin", "handle_live_diagnostic"}
    nodes = [n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name in names]
    camera = AsyncMock(return_value={"status": "video_received"})
    lookup = AsyncMock(side_effect=[SimpleNamespace(is_admin=False), SimpleNamespace(is_admin=True)])
    hass = SimpleNamespace(auth=SimpleNamespace(async_get_user=lookup))
    namespace = dict(HomeAssistant=object, ServiceCall=object, Unauthorized=Unauthorized,
                     hass=hass, _coordinator=lambda _hass: SimpleNamespace(live_diagnostic=camera))
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "service", "exec"), namespace)

    async def exercise():
        for user_id in (None, "other-user"):
            with pytest.raises(Unauthorized):
                await namespace["handle_live_diagnostic"](SimpleNamespace(
                    context=SimpleNamespace(user_id=user_id), data={"camera_serial": SERIAL}
                ))
        camera.assert_not_awaited()
        assert await namespace["handle_live_diagnostic"](SimpleNamespace(
            context=SimpleNamespace(user_id="admin"), data={"camera_serial": SERIAL}
        )) == {"status": "video_received"}
        camera.assert_awaited_once_with(SERIAL)
    asyncio.run(exercise())
