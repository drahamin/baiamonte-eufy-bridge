"""Helpers for retaining and presenting verified Eufy snapshot bytes."""

from __future__ import annotations

import base64
import hashlib
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from io import BytesIO

try:
    from PIL import Image, ImageEnhance, ImageOps, ImageStat
except ImportError:  # Home Assistant includes Pillow; keep import tests portable.
    Image = ImageEnhance = ImageOps = ImageStat = None

MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024
MAX_ENHANCE_BYTES = 3 * 1024 * 1024
# Exact fingerprints of observed raw and dashboard Pro RTC "Device is offline" JPEGs.
# Keep this conservative: no brightness/entropy heuristic may reject real scenes.
_OFFLINE_PLACEHOLDER_HASHES = {
    "55a86000e88b5886fce76325846caeaaf6e95f9c1a57a254eb844921ad2e1326",
    "e602ed97d64a068a271a0c69c68a72b53b0f28b824be5267db104deda63f98b4",
    "2dae851f7f51328eca3e2e1623c193f91340b0d73d7515e749a5510241184404",
    "34620f910dfc2094b3c09a4f8547c472f3564c7b5b93f1768691dce87e70df99",
}
_OFFLINE_PLACEHOLDER_SIZES = {30546, 31126, 41342, 40607}


def decode_inline_snapshot(value: object) -> bytes:
    """Decode bounded Pro data URIs/URL-safe base64, including firmware line whitespace."""
    if not isinstance(value, str) or len(value) > MAX_SNAPSHOT_BYTES * 4 // 3 + 65_536:
        return b""
    if value.startswith("data:"):
        prefix, separator, value = value.partition(",")
        if not separator or prefix not in {"data:image/jpeg;base64", "data:image/png;base64", "data:image/webp;base64"}:
            return b""
    encoded = "".join(value.split()).replace("-", "+").replace("_", "/")
    encoded += "=" * (-len(encoded) % 4)
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError):
        return b""
    return decoded if is_valid_snapshot(decoded) else b""


def evidence_identity(wrapper: object) -> tuple[str | None, str | None, int | None]:
    """Return camera, station and channel identity from a retained evidence row.

    HomeBase Pro firmware moves these identifiers between the joined wrapper,
    history row and ``latest_update.event``. Keep the extraction in one small,
    dependency-free helper so snapshot matching never has to rely on a mutable
    camera display name.
    """
    if not isinstance(wrapper, dict):
        return None, None, None
    record = wrapper.get("record") if isinstance(wrapper.get("record"), dict) else wrapper
    history = record.get("history") if isinstance(record.get("history"), dict) else {}
    latest = record.get("latest_update") if isinstance(record.get("latest_update"), dict) else {}
    latest_event = latest.get("event") if isinstance(latest.get("event"), dict) else {}
    candidates = (record, history, latest, latest_event)

    def first_text(*names: str) -> str | None:
        for candidate in candidates:
            for name in names:
                value = candidate.get(name)
                if value not in (None, ""):
                    return str(value)[:128]
        return None

    channel = None
    for candidate in candidates:
        for name in ("device_channel", "deviceChannel", "channel", "mChannel"):
            try:
                value = int(candidate.get(name))
            except (TypeError, ValueError):
                continue
            if 0 <= value <= 255:
                channel = value
                break
        if channel is not None:
            break

    return (
        first_text("device_sn", "deviceSn", "device_serial", "deviceSerial"),
        first_text("station_sn", "stationSn", "aic_sn", "aicSn"),
        channel,
    )


def disk_cache_source(source: object) -> str:
    """Mark restored evidence once, even across repeated Core restarts."""
    value = str(source or "event")
    while value.startswith("disk_cache:"):
        value = value.removeprefix("disk_cache:")
    return f"disk_cache:{value or 'event'}"


def snapshot_source_has_capture_time(source: object) -> bool:
    """Return whether ``image_last_updated`` is the image capture time.

    A websocket ``picture`` property has no capture timestamp. Its local receipt
    time must not outrank a dated cloud/HomeBase event because bridges replay
    those properties during startup and the underlying image can be days old.
    """
    value = str(source or "")
    while value.startswith("disk_cache:"):
        value = value.removeprefix("disk_cache:")
    return value not in {"", "push_cache", "push_event"}


def dated_picture_evidence(value: object, now: datetime) -> tuple[bytes, datetime, str] | None:
    """Read provider-dated picture metadata, never a local download/receipt time."""
    if not isinstance(value, dict) or value.get("source") not in {"homebase_pro_aic", "homebase_event", "cloud_cover", "push_motion"}:
        return None
    stamped = value.get("capturedAt")
    if not isinstance(stamped, str):
        return None
    try:
        captured = datetime.fromisoformat(stamped.replace("Z", "+00:00"))
        if captured.tzinfo is None:
            return None
        captured = captured.astimezone(timezone.utc)
        if captured.year < 2000 or captured > now + timedelta(minutes=5):
            return None
        content = value.get("data")
        if isinstance(content, dict):
            content = content.get("data")
        if not isinstance(content, (bytes, bytearray, list)) or len(content) > MAX_SNAPSHOT_BYTES:
            return None
        content = bytes(content)
    except (ValueError, TypeError, OverflowError):
        return None
    return (content, captured, value["source"]) if is_valid_snapshot(content) else None


def cached_snapshot_outranks_current(
    current_source: object,
    current_updated_at: object,
    cached_source: object,
    cached_updated_at: object,
) -> bool:
    """Prefer a dated durable capture over an undated startup picture.

    The bridge replays valid but potentially old ``push_cache`` bytes during
    inventory.  Those bytes must not replace a newer explicit/event capture
    merely because they arrived later during a restart.
    """
    if not snapshot_source_has_capture_time(cached_source):
        return False
    if not snapshot_source_has_capture_time(current_source):
        return cached_updated_at is not None
    if cached_updated_at is None:
        return False
    if current_updated_at is None:
        return True
    try:
        return cached_updated_at > current_updated_at
    except TypeError:
        return False


def is_valid_snapshot(content: object) -> bool:
    """Return whether content is a bounded JPEG, PNG, or WebP image."""
    if not isinstance(content, (bytes, bytearray, memoryview)):
        return False
    value = bytes(content)
    if (len(value) in _OFFLINE_PLACEHOLDER_SIZES
            and hashlib.sha256(value).hexdigest() in _OFFLINE_PLACEHOLDER_HASHES):
        return False
    return 1000 < len(value) <= MAX_SNAPSHOT_BYTES and (
        value.startswith(b"\xff\xd8\xff")
        or value.startswith(b"\x89PNG\r\n\x1a\n")
        or (value.startswith(b"RIFF") and value[8:12] == b"WEBP")
    )


def snapshot_dimensions(content: object) -> tuple[int, int]:
    """Return verified image dimensions without trusting remote metadata."""
    if Image is None or not is_valid_snapshot(content):
        return 0, 0
    try:
        with Image.open(BytesIO(bytes(content))) as image:
            return int(image.width), int(image.height)
    except (OSError, ValueError):
        return 0, 0


@lru_cache(maxsize=12)
def enhance_dashboard_snapshot(content: bytes) -> bytes:
    """Improve Eufy cover thumbnails without touching live video.

    Some current camera models expose only a compressed event cover to the
    compatibility bridge. Their JPEG is visibly washed out, overexposed, or
    soft compared with the Eufy application. Apply bounded tonal recovery to
    low-dynamic-range frames and mild sharpening to every small cover. The
    byte-keyed cache means the work runs once per changed image, not once per
    dashboard request.
    """
    if (
        Image is None
        or not content.startswith(b"\xff\xd8\xff")
        or len(content) > MAX_ENHANCE_BYTES
    ):
        return content
    try:
        with Image.open(BytesIO(content)) as source:
            source.load()
            if source.width < 160 or source.height < 90:
                return content
            image = ImageOps.exif_transpose(source).convert("RGB")
        grayscale = image.convert("L")
        stats = ImageStat.Stat(grayscale)
        mean = float(stats.mean[0])
        deviation = float(stats.stddev[0])
        # Recover the gray veil and clipped-looking indoor covers shown by the
        # affected T8160/T8410/T8441 families. Preserve naturally balanced cards.
        if deviation < 48 or mean < 58 or mean > 198:
            image = ImageOps.autocontrast(image, cutoff=(0.35, 0.35), preserve_tone=True)
            image = ImageEnhance.Contrast(image).enhance(1.10)
            image = ImageEnhance.Color(image).enhance(1.08)
        image = ImageEnhance.Sharpness(image).enhance(1.30)
        output = BytesIO()
        image.save(output, format="JPEG", quality=91, optimize=True, progressive=True)
        result = output.getvalue()
        return result if is_valid_snapshot(result) else content
    except (OSError, TypeError, ValueError):
        return content


def product_snapshot_bytes(product, fallback: bytes | None = None) -> bytes | None:
    """Return a product's verified raw frame without CPU-heavy presentation work.

    This helper is called from Home Assistant entity properties and update
    callbacks.  JPEG enhancement belongs in the async image-serving path so a
    large camera inventory cannot block Core's event loop while states render.
    """
    try:
        content = product.picture_bytes
    except (KeyError, TypeError, ValueError):
        content = None
    if is_valid_snapshot(content):
        return bytes(content)
    return bytes(fallback) if is_valid_snapshot(fallback) else None


def snapshot_needs_recovery(
    content: bytes, updated_at: object, now: datetime, *, source: object
) -> bool:
    """Use dated image evidence to decide whether to skip stored-history recovery."""
    if (
        not is_valid_snapshot(content)
        or not isinstance(updated_at, datetime)
        or not snapshot_source_has_capture_time(source)
    ):
        return True
    if updated_at.tzinfo is None:
        updated_at = updated_at.replace(tzinfo=timezone.utc)
    # Future timestamps cannot establish freshness either.
    return updated_at > now + timedelta(minutes=5) or now - updated_at >= timedelta(hours=24)


def snapshot_capture_interval(properties: dict, metadata: dict | None = None) -> timedelta:
    """A solar-charged battery camera still uses the battery rotation."""
    battery_fields = {"battery", "batteryLow", "batteryTemperature", "powerSource"}
    if battery_fields.intersection(properties) or battery_fields.intersection(metadata or {}):
        return timedelta(hours=6)
    return timedelta(hours=1)


def scheduled_capture_is_recent(
    source: object, captured_at: object, now: datetime, interval: timedelta,
) -> bool:
    """Only a verified live still can take the place of a scheduled capture."""
    source = str(source or "").removeprefix("disk_cache:")
    if not source.startswith(("scheduled_live_capture", "explicit_live_capture")):
        return False
    if not isinstance(captured_at, datetime):
        return False
    if captured_at.tzinfo is None:
        captured_at = captured_at.replace(tzinfo=timezone.utc)
    return -timedelta(minutes=5) <= now - captured_at < interval


def snapshot_is_small_motion_cover(content: object, source: object) -> bool:
    """Find small landscape event covers that a decoded still can improve."""
    if str(source or "").split(":")[-1] not in {
        "push_motion", "cloud_cover", "homebase_event", "homebase_pro_aic",
    }:
        return False
    width, height = snapshot_dimensions(content)
    return width >= height > 0 and (width < 960 or height < 540)


def background_capture_has_power(properties: dict, metadata: dict | None = None) -> bool:
    """Require a known charge above 60% before waking a battery camera."""
    if snapshot_capture_interval(properties, metadata) == timedelta(hours=1):
        return True
    value = properties.get("battery")
    if isinstance(value, bool):
        return False
    try:
        return 60 < float(value) <= 100
    except (TypeError, ValueError):
        return False
