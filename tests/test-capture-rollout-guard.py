"""Exercise the one-rollout marker and the real capture admission methods."""

import ast
import asyncio
import json
import runpy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

ROOT = Path(__file__).resolve().parents[1] / "custom_components/eufy_security"
BLOCKED = runpy.run_path(str(ROOT / "capture_guard.py"))["physical_capture_blocked"]
NOW = datetime(2026, 12, 10, 21, 0, tzinfo=timezone.utc)


def marker(path, **extra):
    data = dict(entry_id="miami-entry", issued_at=NOW.isoformat(),
                expires_at=(NOW + timedelta(minutes=30)).isoformat())
    path.write_text(json.dumps(data | extra))
    path.chmod(0o600)


def test_marker_is_opt_in_owned_bounded_and_expires(tmp_path):
    path = tmp_path / "guard"
    assert not BLOCKED(path, "miami-entry", NOW)
    marker(path)
    assert BLOCKED(path, "miami-entry", NOW)
    assert not BLOCKED(path, "miami-entry", NOW + timedelta(minutes=30))
    assert BLOCKED(path, "wrong-entry", NOW + timedelta(minutes=31))
    path.unlink()
    assert not BLOCKED(path, "miami-entry", NOW)


def test_unsafe_markers_do_not_release_capture(tmp_path):
    path = tmp_path / "guard"
    marker(path, expires_at=(NOW + timedelta(days=1)).isoformat())
    assert BLOCKED(path, "miami-entry", NOW)
    marker(path, issued_at=(NOW + timedelta(seconds=1)).isoformat())
    assert BLOCKED(path, "miami-entry", NOW)
    path.write_text("broken")
    assert BLOCKED(path, "miami-entry", NOW)
    path.write_bytes(b"x" * 1025)
    assert BLOCKED(path, "miami-entry", NOW)
    marker(path)
    path.chmod(0o644)
    assert BLOCKED(path, "miami-entry", NOW)
    path.unlink()
    path.symlink_to(tmp_path / "missing")
    assert BLOCKED(path, "miami-entry", NOW)


def method(filename, name, namespace):
    tree = ast.parse((ROOT / filename).read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == name)
    exec(compile(ast.Module(body=[node], type_ignores=[]), filename, "exec"), namespace)
    return namespace[name]


def test_camera_level_automation_and_pro_dispatch_are_blocked_but_saved_still_is_readable():
    async def exercise():
        live = AsyncMock()
        native_live = AsyncMock()
        guard = AsyncMock(return_value=True)
        coordinator = SimpleNamespace(async_physical_capture_blocked=guard,
            _pro_evidence_lock=asyncio.Lock(), _api=SimpleNamespace(capture_live_snapshot=native_live))
        camera = SimpleNamespace(coordinator=coordinator, _scheduled_snapshot_lock=asyncio.Lock(),
            product=SimpleNamespace(start_livestream=live, snapshot_source="homebase_local"),
            _last_image=b"saved still",
            hass=SimpleNamespace(async_add_executor_job=AsyncMock(return_value=b"saved still")))
        capture = method("camera.py", "async_refresh_stale_snapshot", {})
        pro = method("camera.py", "_capture_pro_snapshot", {})
        assert not await capture(camera, force=False)
        assert not await capture(camera, force=True)
        assert not await pro(camera, SimpleNamespace(serial_no="hub"))
        live.assert_not_awaited()
        native_live.assert_not_awaited()
        checks = guard.await_count
        cached = method("camera.py", "async_camera_image", {
            "product_snapshot_bytes": lambda *_: b"saved still", "enhance_dashboard_snapshot": lambda b: b,
        })
        assert await cached(camera) == b"saved still"
        assert guard.await_count == checks
    asyncio.run(exercise())
