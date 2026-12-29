"""Behavior checks for passive reachability and bounded saved thumbnail reads."""

import ast
import asyncio
import importlib.util
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

BASE = Path(__file__).resolve().parents[1] / "custom_components/eufy_security"


def load_helper(name):
    spec = importlib.util.spec_from_file_location(name, BASE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


snapshot = load_helper("snapshot")
tree = ast.parse((BASE / "stored_event_snapshot.py").read_text())
tree.body = [
    node for node in tree.body
    if not (isinstance(node, ast.ImportFrom) and node.level)
    and not (isinstance(node, ast.Import) and node.names[0].name == "aiohttp")
]
namespace = dict(
    aiohttp=SimpleNamespace(ClientError=type("ClientError", (Exception,), {})),
    StreamStatus=SimpleNamespace(IDLE="idle", STREAMING="streaming"),
    FailedCommandException=type("FailedCommandException", (Exception,), {}),
    WebSocketConnectionException=type("WebSocketConnectionException", (Exception,), {}),
    event_in_window=load_helper("evidence").event_in_window,
    **{name: getattr(snapshot, name) for name in (
        "evidence_identity", "product_snapshot_bytes", "snapshot_source_has_capture_time",
    )},
)
exec(compile(tree, str(BASE / "stored_event_snapshot.py"), "exec"), namespace)
Refresh = namespace["SavedEventSnapshotRefresh"]
FRAME = b"\xff\xd8\xff" + b"frame" * 250


class TestCameraState(SimpleNamespace):
    __test__ = False

    @property
    def picture_bytes(self):
        return self.properties.get("picture", {}).get("data")


def setup(model="T9000"):
    now = datetime.now(timezone.utc)
    camera = TestCameraState(
        serial_no="yard", properties={"stationSerialNumber": "hub", "connected": True},
        retired=False, stream_status="idle", image_last_updated=None, snapshot_source=None,
        notify_state_update=Mock(),
    )
    station = SimpleNamespace(serial_no="hub", model=model, retired=False)
    timestamps = (now - timedelta(seconds=4), now - timedelta(seconds=1))
    event = dict(
        event_id="event", start=timestamps[0].isoformat(), end=timestamps[1].isoformat(),
        source="homebase_pro_aic", has_thumbnail=True,
    )
    record = {"device_sn": "yard", "station_sn": "hub", "device_channel": 3}
    owner = SimpleNamespace(
        available=True, devices={"yard": camera}, stations={"hub": station},
        hass=SimpleNamespace(loop=asyncio.get_running_loop(), async_create_background_task=lambda coro, _name: asyncio.create_task(coro)),
        _api=SimpleNamespace(camera_detection_listener=None),
        _snapshot_refresh_lock=asyncio.Lock(), _evidence_records={"event": {"record": record}},
        _last_snapshot_event_ids={}, _schedule_snapshot_cache_write=Mock(),
        search_evidence=AsyncMock(return_value={"events": [event]}),
        evidence_thumbnail=AsyncMock(return_value=(FRAME, "image/jpeg")),
        _device_channel=lambda _: 3, _valid_snapshot=lambda data: data == FRAME,
    )
    return Refresh(owner), owner, camera, station, event, record, now


def test_delayed_cover_retries_and_publishes_original_capture_time(monkeypatch):
    monkeypatch.setitem(namespace, "_THUMBNAIL_READ_DELAYS", (0, 0))

    async def exercise():
        refresh, owner, camera, _, event, _, _ = setup()
        owner.search_evidence.side_effect = [{"events": []}, {"events": [event]}]
        refresh.detected(camera)
        refresh.detected(camera)
        await refresh._task
        assert owner.search_evidence.await_count == 2
        owner.search_evidence.assert_awaited_with(
            source="local", days=1, max_results=40, homebase_only=True,
            station_serial="hub", device_serial="yard",
        )
        owner.evidence_thumbnail.assert_awaited_once_with("event")
        assert camera.image_last_updated == datetime.fromisoformat(event["start"])
        assert camera.properties["picture"]["data"] == FRAME
        owner._schedule_snapshot_cache_write.assert_called_once()
        refresh.detected(camera)
        assert "yard" in refresh._pending
        await refresh.close()
        assert not refresh._pending

    asyncio.run(exercise())


def test_read_rejects_wrong_channel_conflicting_camera_and_unfinished_event():
    async def exercise():
        refresh, owner, camera, station, event, record, now = setup()
        record["device_channel"] = 4
        assert not await refresh._read_thumbnail(camera, station, now)
        record["device_channel"] = 3
        record["history"] = {"device_sn": "different-camera"}
        assert not await refresh._read_thumbnail(camera, station, now)
        record.pop("history")
        event["end"] = (now + timedelta(seconds=10)).isoformat()
        assert not await refresh._read_thumbnail(camera, station, now)
        owner.evidence_thumbnail.assert_not_awaited()

    asyncio.run(exercise())


def test_late_thumbnail_preserves_newer_image_during_download():
    async def exercise():
        refresh, owner, camera, station, _, _, now = setup()

        async def concurrent_update(_event):
            camera.image_last_updated = now
            camera.snapshot_source = "explicit_live_capture"
            camera.properties["picture"] = {"data": b"\xff\xd8\xff" + b"new" * 400}
            return FRAME, "image/jpeg"

        owner.evidence_thumbnail.side_effect = concurrent_update
        assert await refresh._read_thumbnail(camera, station, now)
        assert camera.snapshot_source == "explicit_live_capture"
        owner._schedule_snapshot_cache_write.assert_not_called()

    asyncio.run(exercise())


def test_active_station_and_guest_never_start_a_saved_read(monkeypatch):
    monkeypatch.setitem(namespace, "_THUMBNAIL_READ_DELAYS", (0, 0))

    async def exercise():
        refresh, owner, camera, _, _, _, _ = setup()
        camera.properties["guestSavedImage"] = True
        refresh.detected(camera)
        assert refresh._task is None
        del camera.properties["guestSavedImage"]
        camera.stream_status = "streaming"
        refresh.detected(camera)
        await refresh._task
        owner.search_evidence.assert_not_awaited()

    asyncio.run(exercise())


def test_activity_is_independent_of_snapshot_and_preserves_connection_loss():
    now = datetime.now(timezone.utc)
    camera = SimpleNamespace(
        properties={"connected": True}, last_detection_at=now, connection_reason=None,
    )
    reachability = namespace["camera_reachability"]
    assert reachability(camera, False) == "recent_activity"
    camera.properties["connected"] = False
    assert reachability(camera, False) == "connection_reported_down"
    camera.connection_reason = "idle-sleep"
    assert reachability(camera, False) == "recent_activity"
    camera.last_detection_at -= timedelta(hours=1)
    assert reachability(camera, False) == "unknown"
    assert reachability(camera, True) == "active_stream"


def test_busy_maintenance_does_not_consume_detection_retries(monkeypatch):
    monkeypatch.setitem(namespace, "_THUMBNAIL_READ_DELAYS", (0, 0))

    async def exercise():
        refresh, owner, camera, _, _, _, _ = setup()
        lock = owner._snapshot_refresh_lock
        async with lock:
            refresh.detected(camera)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            owner.search_evidence.assert_not_awaited()
        await refresh._task
        owner.search_evidence.assert_awaited_once()
        owner.evidence_thumbnail.assert_awaited_once_with("event")

    asyncio.run(exercise())
