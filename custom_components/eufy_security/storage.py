"""Read-only S380 storage figures; no disk identifiers or filesystem paths."""
import math


def storage_figures(properties: dict) -> dict:
    raw = properties.get("storageInfoHdd")
    if not isinstance(raw, dict):
        return {}
    def number(key):
        value = raw.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            return None
        return value
    # disk_size is not the same unit on every firmware. Only the app's explicit MiB field is used.
    total, capacity, used = (number(key) for key in ("disk_size_1024", "video_size", "video_used"))
    result = {}
    if total is not None and total > 0:
        result["capacity"] = round(total / 1024, 2)
    if capacity is not None and used is not None and capacity > 0 and used <= capacity:
        result.update(recording_capacity=round(capacity / 1024, 2), used=round(used / 1024, 2),
                      free=round((capacity - used) / 1024, 2), used_percent=round(used * 100 / capacity, 1))
    return result
