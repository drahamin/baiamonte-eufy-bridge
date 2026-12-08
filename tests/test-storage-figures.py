"""Validate S380 telemetry units, missing drives and malformed reports."""
import ast
import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

ROOT = Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location("storage", ROOT / "custom_components/eufy_security/storage.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_native_mib_fields_are_converted_without_disk_identifiers():
    report = {"storageInfoHdd": {"disk_size_1024": 1048576, "video_size": 1024000, "video_used": 512000, "disk_size": 999, "serial_number": "private", "disk_path": "/private"}}
    assert module.storage_figures(report) == {"capacity": 1024, "recording_capacity": 1000, "used": 500, "free": 500, "used_percent": 50}


def test_missing_ambiguous_or_invalid_figures_never_become_zero_free_space():
    assert module.storage_figures({}) == {}
    assert module.storage_figures({"storageInfoHdd": {"disk_size": 1024}}) == {}
    for invalid in [None, "100", True, float("nan"), float("inf"), -1]:
        assert module.storage_figures({"storageInfoHdd": {"video_size": 100, "video_used": invalid}}) == {}
    assert module.storage_figures({"storageInfoHdd": {"video_size": 100, "video_used": 101}}) == {}
    assert module.storage_figures({"storageInfoHdd": {"video_size": 100, "video_used": 0}})["used_percent"] == 0


def test_storage_request_is_scoped_to_s380_not_pro_or_standalone_cameras():
    tree = ast.parse((ROOT / "custom_components/eufy_security/coordinator.py").read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "refresh_homebase_storage")
    scope = {}
    exec(compile(ast.Module(body=[node], type_ignores=[]), "storage-service", "exec"), scope)
    api = SimpleNamespace(get_storage_info=AsyncMock())
    coordinator = SimpleNamespace(_api=api, stations={name: SimpleNamespace(serial_no=name, model=model) for name, model in [("s380", "T8030"), ("pro", "T9000"), ("cam", "T8423")]})
    assert asyncio.run(scope["refresh_homebase_storage"](coordinator)) == {"requested": 1, "models": ["T8030"]}
    api.get_storage_info.assert_awaited_once_with("s380")
