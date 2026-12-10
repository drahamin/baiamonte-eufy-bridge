"""One-rollout physical snapshot admission interlock."""

import json
import os
import stat
from datetime import datetime, timedelta, timezone

MARKER = "baiamonte_eufy_capture_rollout_guard"
MAX_WINDOW = timedelta(minutes=45)
MAX_BYTES = 1024


def physical_capture_blocked(path: str, entry_id: str, now: datetime | None = None) -> bool:
    """Absent, or a correctly owned expired marker, permits normal admission.

    Install a private regular file atomically before starting the rollout.
    Do not remove it until saved-only testing ends; choose an expiry that
    covers the whole window. Invalid or unreadable markers fail closed.
    """
    now = now or datetime.now(timezone.utc)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.geteuid():
            return True
        with os.fdopen(fd, "rb", closefd=False) as handle:
            raw = handle.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return True
        marker = json.loads(raw)
        if not isinstance(marker, dict) or set(marker) != {"entry_id", "issued_at", "expires_at"}:
            return True
        if not entry_id or marker["entry_id"] != entry_id:
            return True
        issued = datetime.fromisoformat(marker["issued_at"])
        expires = datetime.fromisoformat(marker["expires_at"])
        if issued.utcoffset() != timedelta(0) or expires.utcoffset() != timedelta(0):
            return True
        if issued > now or not timedelta(0) < expires - issued <= MAX_WINDOW:
            return True
        return now < expires
    except (OSError, TypeError, ValueError, RecursionError):
        return True
    finally:
        os.close(fd)
