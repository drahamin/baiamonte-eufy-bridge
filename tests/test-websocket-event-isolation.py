import ast
import asyncio
import logging
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]


def test_bad_events_cannot_strand_later_pictures_or_aic_replies(caplog):
    class EarlyEvent(Exception): pass
    namespace = {"asyncio": asyncio, "DeviceNotInitializedYetException": EarlyEvent,
                 "_LOGGER": logging.getLogger("test.eufy.event.isolation")}
    tree = ast.parse((ROOT / "custom_components/eufy_security/eufy_security_api/web_socket_client.py").read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "_process_events")
    exec(compile(ast.Module(body=[node], type_ignores=[]), "worker", "exec"), namespace)
    async def exercise():
        dispatched = []
        reply = asyncio.get_running_loop().create_future()
        async def receive(value):
            if value == "early": raise EarlyEvent("private event body")
            if value == "invalid": raise ValueError("private image bytes")
            dispatched.append(value)
            if value == "aic": reply.set_result("records received")
        client = SimpleNamespace(_event_ready=asyncio.Event(), _pending_events=OrderedDict(enumerate(["early", "invalid", "picture", "aic"])), message_callback=receive, _event_errors=0)
        client._event_ready.set()
        task = asyncio.create_task(namespace["_process_events"](client))
        try:
            assert await asyncio.wait_for(reply, .5) == "records received"
            assert dispatched == ["picture", "aic"]
            assert not task.done() and client._event_errors == 1
        finally:
            task.cancel()
            await task
    asyncio.run(exercise())
    assert "ValueError" in caplog.text
    assert "private" not in caplog.text


def test_event_health_diagnostic_reads_local_state_without_pro_queries():
    tree = ast.parse((ROOT / "custom_components/eufy_security/http.py").read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "EventWorkerDiagnosticsView")
    assert any(isinstance(n, ast.Assign) and any(getattr(t, "id", None) == "requires_auth" for t in n.targets) and n.value.value is True for n in cls.body)
    method = next(n for n in cls.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "get")
    namespace = {"web": SimpleNamespace(json_response=lambda result, **kw: result), "KEY_HASS": "hass"}
    exec(compile(ast.Module(body=[method], type_ignores=[]), "diagnostics", "exec"), namespace)
    client = SimpleNamespace(available=True, event_task=SimpleNamespace(done=lambda: False), _event_errors=2, _pending_events={"one": 1})
    view = SimpleNamespace(_coordinator_getter=lambda hass: SimpleNamespace(_api=SimpleNamespace(_client=client)))
    result = asyncio.run(namespace["get"](view, SimpleNamespace(app={"hass": object()})))
    assert result == {"connected": True, "worker_active": True, "skipped_invalid_events": 2, "pending_events": 1,
                      "discovery_recovery": {}, "connection_reasons": {key: 0 for key in
                      ("connected", "peer-closed", "timed-out", "local", "idle-sleep", "socket-closed")}}
