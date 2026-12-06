"""Dependency-free tests for canonical snapshot retention."""

from __future__ import annotations

import importlib.util
from datetime import datetime, timezone
from pathlib import Path

MODULE = (
    Path(__file__).parents[1]
    / "custom_components/eufy_security/snapshot.py"
)
SPEC = importlib.util.spec_from_file_location("baiamonte_snapshot", MODULE)
assert SPEC and SPEC.loader
snapshot = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(snapshot)


class Product:
    """Minimal camera product used by the helper tests."""

    def __init__(self, content):
        self.picture_bytes = content


def test_valid_product_snapshot_replaces_fallback() -> None:
    current = b"\xff\xd8\xff" + (b"a" * 1200)
    fallback = b"\xff\xd8\xff" + (b"b" * 1200)
    assert snapshot.product_snapshot_bytes(Product(current), fallback) == current


def test_empty_product_snapshot_preserves_fallback() -> None:
    fallback = b"\xff\xd8\xff" + (b"b" * 1200)
    assert snapshot.product_snapshot_bytes(Product(b""), fallback) == fallback


def test_malformed_product_snapshot_is_not_advertised() -> None:
    assert snapshot.product_snapshot_bytes(Product(b"not-an-image")) is None


def test_product_state_snapshot_never_runs_dashboard_enhancement(monkeypatch) -> None:
    current = b"\xff\xd8\xff" + (b"a" * 1200)
    monkeypatch.setattr(
        snapshot,
        "enhance_dashboard_snapshot",
        lambda _content: (_ for _ in ()).throw(AssertionError("must run in executor")),
    )

    assert snapshot.product_snapshot_bytes(Product(current)) == current


def test_camera_and_image_enhancement_runs_in_executor() -> None:
    root = Path(__file__).resolve().parents[1]
    camera = (root / "custom_components/eufy_security/camera.py").read_text()
    image = (root / "custom_components/eufy_security/image.py").read_text()

    assert "await self.hass.async_add_executor_job(" in camera
    assert "await self.hass.async_add_executor_job(" in image


def test_disk_cache_source_is_idempotent_across_restarts() -> None:
    assert snapshot.disk_cache_source("push_event") == "disk_cache:push_event"
    assert snapshot.disk_cache_source("disk_cache:push_event") == "disk_cache:push_event"
    assert snapshot.disk_cache_source("disk_cache:disk_cache:push_event") == "disk_cache:push_event"


def test_push_receipt_time_does_not_outrank_dated_evidence() -> None:
    assert snapshot.snapshot_source_has_capture_time(None) is False
    assert snapshot.snapshot_source_has_capture_time("push_cache") is False
    assert snapshot.snapshot_source_has_capture_time("push_event") is False
    assert snapshot.snapshot_source_has_capture_time("disk_cache:push_event") is False


def test_dated_evidence_source_can_be_compared_by_time() -> None:
    assert snapshot.snapshot_source_has_capture_time("account_index") is True
    assert snapshot.snapshot_source_has_capture_time("homebase_pro_aic") is True
    assert snapshot.snapshot_source_has_capture_time("hybrid_index") is True
    assert snapshot.snapshot_source_has_capture_time("disk_cache:hybrid_index") is True


def test_dated_explicit_capture_outranks_undated_startup_picture() -> None:
    captured = datetime(2026, 11, 1, 23, 43, tzinfo=timezone.utc)
    assert snapshot.cached_snapshot_outranks_current(
        "push_cache", None, "explicit_live_capture", captured
    ) is True


def test_undated_cache_never_replaces_another_valid_picture() -> None:
    assert snapshot.cached_snapshot_outranks_current(
        "explicit_live_capture",
        datetime(2026, 11, 1, tzinfo=timezone.utc),
        "push_cache",
        None,
    ) is False


def test_newer_dated_cache_replaces_older_dated_picture() -> None:
    older = datetime(2026, 10, 31, tzinfo=timezone.utc)
    newer = datetime(2026, 11, 1, tzinfo=timezone.utc)
    assert snapshot.cached_snapshot_outranks_current(
        "hybrid_index", older, "explicit_live_capture", newer
    ) is True


def test_snapshot_dimensions_reads_verified_image_geometry() -> None:
    from io import BytesIO
    from PIL import Image

    output = BytesIO()
    Image.new("RGB", (1920, 1080), "navy").save(output, format="JPEG")

    assert snapshot.snapshot_dimensions(output.getvalue()) == (1920, 1080)
    assert snapshot.snapshot_dimensions(b"not-an-image") == (0, 0)


def test_recognition_image_uses_stored_recording_without_live_video() -> None:
    root = Path(__file__).resolve().parents[1]
    coordinator = (root / "custom_components/eufy_security/coordinator.py").read_text()
    http = (root / "custom_components/eufy_security/http.py").read_text()
    method = coordinator[
        coordinator.index("async def evidence_recognition_image"):
        coordinator.index("async def _remux_recording")
    ]

    assert "video = await self.evidence_video(event_id)" in method
    assert "await self._recording_still(video)" in method
    assert "start_livestream" not in method
    assert 'url = "/api/baiamonte_eufy/evidence/{event_id}/recognition-image"' in http


def test_missing_camera_snapshots_use_bounded_saved_event_recovery() -> None:
    root = Path(__file__).resolve().parents[1]
    client = (
        root
        / "eufy-mega-ws/vendor/eufy-security-client/src/eufysecurity.ts"
    ).read_text()
    method = client[
        client.index("private async hydrateMissingSnapshotsFromHistory"):
        client.index("public close(): void")
    ]

    assert "Math.min(4, missing.length)" in method
    assert "getAllHistoryEvents(filter, 25)" in method
    assert "getAllVideoEvents(filter, 25)" in method
    assert "getAllAlarmEvents(filter, 25)" in method
    assert "for (const record of candidates)" in method
    assert "startLivestream" not in method
    assert "start_livestream" not in method


def test_explicit_snapshot_recovers_a_stale_preparing_stream_once() -> None:
    root = Path(__file__).resolve().parents[1]
    camera = (root / "custom_components/eufy_security/camera.py").read_text()
    method = camera[
        camera.index("async def async_refresh_stale_snapshot"):
        camera.index("async def _start_livestream")
    ]

    assert "for attempt in range(2)" in method
    assert "self.product.stream_status = StreamStatus.IDLE" in method
    assert "if not self.is_streaming" in method
    assert "if started:" in method


def test_evidence_identity_prefers_serial_and_finds_nested_pro_channel() -> None:
    assert snapshot.evidence_identity(
        {
            "record": {
                "device_sn": "camera-current",
                "history": {"device_sn": "camera-old", "stationSn": "homebase-pro"},
                "latest_update": {"event": {"deviceChannel": "7"}},
            }
        }
    ) == ("camera-current", "homebase-pro", 7)


def test_evidence_identity_supports_current_app_spellings() -> None:
    assert snapshot.evidence_identity(
        {"deviceSerial": "camera-new", "aicSn": "pro-new", "mChannel": 3}
    ) == ("camera-new", "pro-new", 3)


def test_pro_offline_status_images_are_not_camera_snapshots() -> None:
    fixture_dir = Path(__file__).parent / "fixtures"
    good = b"\xff\xd8\xff" + b"g" * (30546 - 3)
    for name in ("pro-offline-cyan.jpg", "pro-offline-violet.jpg", "pro-offline-cyan-raw.jpg", "pro-offline-violet-raw.jpg"):
        content = (fixture_dir / name).read_bytes()
        assert not snapshot.is_valid_snapshot(content)
        assert snapshot.product_snapshot_bytes(Product(content), good) == good
        now = datetime.now(timezone.utc)
        assert snapshot.snapshot_needs_recovery(content, now, now, source="explicit_live_capture")
    assert snapshot.is_valid_snapshot(good)  # Same size is insufficient to reject a scene.


def test_homebase_latest_info_preserves_the_provider_capture_date():
    from datetime import datetime, timezone
    image = b"\xff\xd8\xff" + b"a" * 1200
    now = datetime(2026, 12, 6, tzinfo=timezone.utc)
    value = {"data": image, "capturedAt": "2026-12-05T23:59:00Z", "source": "homebase_event"}
    result = snapshot.dated_picture_evidence(value, now)
    assert result == (image, datetime(2026, 12, 5, 23, 59, tzinfo=timezone.utc), "homebase_event")
    value["capturedAt"] = "2026-12-05 23:59:00"
    assert snapshot.dated_picture_evidence(value, now) is None
