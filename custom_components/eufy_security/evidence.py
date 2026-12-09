"""Privacy-safe normalization for eufy HomeBase evidence indexes."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any

_AI_FAMILIES = {
    "person": ("person", "human", "body"),
    "face": ("face", "facial", "familiar", "stranger"),
    "vehicle": ("vehicle", "car"),
    "pet": ("pet", "animal", "dog", "cat"),
    "package": ("package", "delivery", "parcel"),
    "sound": ("sound", "audio", "noise"),
    "crying": ("cry", "crying"),
    "motion": ("motion", "radar", "loiter"),
}
_DETECTION_BITS = {
    1: "face",
    2: "person",
    4: "vehicle",
    8: "pet",
    128: "sound",
    256: "crying",
    512: "package",
    1024: "package",
    2048: "package",
}
_STORAGE_NAMES = {0: "unspecified", 1: "local", 2: "cloud", 3: "local_and_cloud"}
_LOCAL_STORAGE_NAMES = {
    0: "unspecified",
    1: "emmc",
    2: "disk",
    3: "sd_card",
    4: "sensor",
    5: "alarm",
}
_PRIVATE_FIELD = re.compile(
    r"(^|_)(account|cipher|credential|did|device_sn|email|imei|imsi|license|"
    r"owner_id|password|path|private|serial|station_sn|token|udid|url|user_id|key|"
    r"person_id|personid|face_id|faceid|group_id|groupid)($|_)",
    re.IGNORECASE,
)


def _field(record: dict[str, Any], *names: str) -> Any:
    """Return the first populated spelling of a bounded database field."""
    for name in names:
        value = record.get(name)
        if value not in (None, ""):
            return value
    return None


def _aic_device_serial(record: dict[str, Any]) -> str | None:
    value = _field(record, "device_sn", "deviceSn", "device_serial", "deviceSerial")
    return str(value)[:128] if value not in (None, "") else None


def _aic_channel(record: dict[str, Any]) -> int | None:
    value = _field(record, "device_channel", "deviceChannel", "channel", "mChannel")
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if 0 <= parsed <= 255 else None


def _aic_person_id(record: dict[str, Any]) -> int | None:
    value = _field(record, "person_id", "personId", "personID")
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _recognized_people(record: dict[str, Any]) -> list[str]:
    """Resolve event person ids through the bounded HomeBase roster."""
    roster = record.get("people") if isinstance(record.get("people"), list) else []
    names: dict[int, str] = {}
    for person in roster[:500]:
        if not isinstance(person, dict):
            continue
        person_id = _aic_person_id(person)
        name = person.get("name")
        if person_id is None or not isinstance(name, str):
            continue
        name = name.strip()[:128]
        if not name or re.fullmatch(r"stranger[_ -]?\d+", name, re.IGNORECASE):
            continue
        names[person_id] = name

    seen: set[int] = set()
    sources: list[Any] = [
        record.get("history"),
        record.get("picture"),
        record.get("events"),
        record.get("evidence"),
        record.get("latest_update"),
    ]

    def visit(value: Any, depth: int = 0) -> None:
        if depth > 5:
            return
        if isinstance(value, dict):
            if (person_id := _aic_person_id(value)) is not None:
                seen.add(person_id)
            for child in list(value.values())[:128]:
                if isinstance(child, (dict, list)):
                    visit(child, depth + 1)
        elif isinstance(value, list):
            for child in value[:200]:
                visit(child, depth + 1)

    visit(sources)
    return sorted({names[person_id] for person_id in seen if person_id in names})


def _iso(value: Any) -> str | None:
    """Return a bounded UTC timestamp from seconds, milliseconds, or ISO text."""
    if value in (None, ""):
        return None
    try:
        if isinstance(value, (int, float)):
            seconds = float(value) / 1000 if float(value) > 10_000_000_000 else float(value)
            return datetime.fromtimestamp(seconds, timezone.utc).isoformat()
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).isoformat()
    except (ValueError, TypeError, OSError):
        return None


def _token(*parts: Any) -> str:
    material = ":".join(str(part or "") for part in parts)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:24]


def _truthy_ai_keys(value: Any) -> set[str]:
    """Infer only AI categories; never return identity, URL, coordinates, or confidence."""
    if isinstance(value, str) and len(value) <= 65_536:
        try:
            value = json.loads(value)
        except (json.JSONDecodeError, TypeError):
            return set()
    found: set[str] = set()

    def visit(item: Any) -> None:
        if isinstance(item, dict):
            for key, child in list(item.items())[:128]:
                lowered = str(key).lower()
                if child not in (None, False, 0, "", [], {}):
                    for family, words in _AI_FAMILIES.items():
                        if any(word in lowered for word in words):
                            found.add(family)
                if isinstance(child, (dict, list)):
                    visit(child)
        elif isinstance(item, list):
            for child in item[:64]:
                visit(child)

    visit(value)
    return found


def _safe_ai_value(value: Any, *, depth: int = 0) -> Any:
    """Retain useful AI output while removing transport and account internals."""
    if depth > 6:
        return None
    if isinstance(value, str):
        if len(value) > 65_536:
            return None
        try:
            parsed = json.loads(value)
        except (json.JSONDecodeError, TypeError):
            return value[:1024]
        return _safe_ai_value(parsed, depth=depth + 1)
    if isinstance(value, dict):
        result = {}
        for key, child in list(value.items())[:256]:
            name = str(key)[:128]
            if _PRIVATE_FIELD.search(name):
                continue
            cleaned = _safe_ai_value(child, depth=depth + 1)
            if cleaned is not None:
                result[name] = cleaned
        return result
    if isinstance(value, list):
        return [
            cleaned
            for child in value[:128]
            if (cleaned := _safe_ai_value(child, depth=depth + 1)) is not None
        ]
    if isinstance(value, (bool, int, float)) or value is None:
        return value
    return str(value)[:1024]


def cloud_ai_details(record: dict[str, Any]) -> dict[str, Any]:
    """Return the complete useful cloud AI result, never its retrieval secrets."""
    faces = record.get("ai_faces") if isinstance(record.get("ai_faces"), list) else []
    analysis = _safe_ai_value(record.get("extra")) or {}
    recognized_people: set[str] = set()
    if isinstance(analysis, dict):
        for key in ("person_name", "personName", "face_name", "faceName"):
            value = analysis.get(key)
            if isinstance(value, str) and value.strip():
                recognized_people.add(value.strip()[:128])
    for face in faces[:64]:
        if not isinstance(face, dict) or face.get("is_stranger"):
            continue
        for key in ("person_name", "personName", "name", "face_name", "faceName"):
            value = face.get(key)
            if isinstance(value, str) and value.strip():
                recognized_people.add(value.strip()[:128])
    return {
        "categories": sorted(
            _truthy_ai_keys(record.get("extra"))
            | ({"person"} if record.get("has_human") else set())
            | ({"face"} if faces else set())
        ),
        "has_human": bool(record.get("has_human")),
        "faces": [
            {
                "position": index + 1,
                "recognition": "stranger" if face.get("is_stranger") else "recognized",
                "has_image": bool(face.get("face_url")),
            }
            for index, face in enumerate(faces[:64])
            if isinstance(face, dict)
        ],
        "analysis": analysis,
        "recognized_people": sorted(recognized_people),
    }


def local_ai_details(record: dict[str, Any], *, s380_person_from_record: bool = False) -> dict[str, Any]:
    """Return HomeBase crop/detection output without paths or numeric identities."""
    pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
    crops = []
    categories: set[str] = set()
    for image_index, picture in enumerate(pictures[:128]):
        if not isinstance(picture, dict):
            continue
        detection = int(picture.get("detection_type") or 0)
        detected = sorted(
            family for bit, family in _DETECTION_BITS.items() if detection & bit
        )
        categories.update(detected)
        crops.append(
            {
                "image_index": image_index,
                "categories": detected,
                "recognized": bool(picture.get("person_recog_flag")),
                "quality": picture.get("crop_pic_quality"),
                "marked": bool(picture.get("pic_marking_flag")),
                "event_time": _iso(picture.get("event_time")),
                "has_image": bool(picture.get("crop_path")),
            }
        )
    history = record.get("history") if isinstance(record.get("history"), dict) else record
    recording_person = s380_person_from_record and history.get("trigger_type") in (4, "4")
    if recording_person:
        categories.add("person")
    return {
        "categories": sorted(categories),
        "person_from_record": bool(recording_person),
        "trigger_type": history.get("trigger_type"),
        "vision": history.get("vision"),
        "self_learning": history.get("self_learning"),
        "crops": crops,
    }


def normalize_face_roster(rows: Any, station_key: str) -> list[dict[str, Any]]:
    """Expose bounded roster names and opaque references, never face templates or paths."""
    result = []
    seen = set()
    for row in rows[:500] if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        identity = _aic_person_id(row)
        name = row.get("name")
        if identity is None or identity in seen or not isinstance(name, str) or not name.strip():
            continue
        seen.add(identity)
        name = name.strip()[:128]
        result.append({
            "reference": _token("roster", station_key, identity),
            "name": name,
            "recognized": re.fullmatch(r"stranger[_ -]?\d+", name, re.IGNORECASE) is None,
        })
    return result


def join_aic_event_data(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Join the Pro's four bounded AIC collections without exposing them."""
    histories_value = data.get("record_list", data.get("recordList"))
    events_value = data.get("eventRecordList", data.get("event_record_list"))
    pictures_value = data.get("recordPictureList", data.get("record_picture_list"))
    evidence_value = data.get("evidenceRecordList", data.get("evidence_record_list"))
    histories = histories_value if isinstance(histories_value, list) else []
    events = events_value if isinstance(events_value, list) else []
    pictures = pictures_value if isinstance(pictures_value, list) else []
    evidence = evidence_value if isinstance(evidence_value, list) else []
    people_value = data.get("personBasicInfoList", data.get("person_basic_info_list"))
    people = people_value if isinstance(people_value, list) else []
    latest = data.get("latest_updates") if isinstance(data.get("latest_updates"), list) else []

    if not histories:
        histories = [
            item.get("event")
            for item in latest[:200]
            if isinstance(item, dict) and isinstance(item.get("event"), dict)
        ]

    def matches(history: dict[str, Any], item: dict[str, Any]) -> bool:
        record_id = _field(history, "record_id", "recordId")
        evidence_id = _field(history, "evidence_id", "evidenceId")
        return bool(
            (record_id is not None and _field(item, "record_id", "recordId") == record_id)
            or (evidence_id is not None and _field(item, "evidence_id", "evidenceId") == evidence_id)
        )

    def latest_conflicts(history: dict[str, Any], item: dict[str, Any]) -> bool:
        candidate = item.get("event") if isinstance(item.get("event"), dict) else item
        expected = _field(history, "record_id", "recordId")
        actual = _field(candidate, "record_id", "recordId")
        return expected is not None and actual is not None and str(expected) != str(actual)

    result = []
    for history in histories[:200]:
        if not isinstance(history, dict):
            continue
        device_sn = _aic_device_serial(history)
        device_channel = _aic_channel(history)
        latest_update = next(
            (
                item
                for item in latest[:200]
                if isinstance(item, dict)
                and not latest_conflicts(history, item)
                and (
                    matches(history, item)
                    or (
                        isinstance(item.get("event"), dict)
                        and matches(history, item["event"])
                    )
                    or (
                        device_sn is not None
                        and (
                            _aic_device_serial(item) == device_sn
                            or (
                                isinstance(item.get("event"), dict)
                                and _aic_device_serial(item["event"]) == device_sn
                            )
                        )
                    )
                    or (
                        device_sn is None
                        and device_channel is not None
                        and (
                            _aic_channel(item) == device_channel
                            or (
                                isinstance(item.get("event"), dict)
                                and _aic_channel(item["event"]) == device_channel
                            )
                        )
                    )
                )
            ),
            {},
        )
        result.append(
            {
                "history": history,
                "events": [item for item in events[:200] if isinstance(item, dict) and matches(history, item)],
                "picture": [item for item in pictures[:200] if isinstance(item, dict) and matches(history, item)],
                "evidence": [item for item in evidence[:200] if isinstance(item, dict) and matches(history, item)],
                "device_sn": device_sn,
                "device_channel": device_channel,
                "station_sn": _field(history, "station_sn", "stationSn", "aic_sn", "aicSn"),
                "latest_update": latest_update,
                "people": [item for item in people[:500] if isinstance(item, dict)],
            }
        )
    return result


def aic_thumbnail_sources(record: dict[str, Any]) -> list[dict[str, Any]]:
    """Keep a recording's image separate from a newer same-camera latest update."""
    history = record.get("history") if isinstance(record.get("history"), dict) else record
    pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
    latest = record.get("latest_update") if isinstance(record.get("latest_update"), dict) else {}
    latest_event = latest.get("event") if isinstance(latest.get("event"), dict) else {}
    sources = [history, *(item for item in pictures[:128] if isinstance(item, dict))]

    def same_record(candidate: dict[str, Any]) -> bool:
        expected = _field(history, "record_id", "recordId")
        actual = _field(candidate, "record_id", "recordId")
        if expected is not None and actual is not None:
            return str(expected) == str(actual)
        expected_path = _field(history, "thumb_path", "thumbPath")
        actual_path = _field(candidate, "thumb_path", "thumbPath")
        expected_time = _iso(_field(history, "start_timestamp", "startTimestamp", "start_time", "startTime"))
        actual_time = _iso(_field(candidate, "start_timestamp", "startTimestamp", "start_time", "startTime"))
        return bool(expected_path and actual_path and expected_path == actual_path
                    and expected_time and expected_time == actual_time)

    if same_record(latest_event):
        sources.extend([latest_event, latest])
    elif same_record(latest):
        sources.append(latest)
    return sources


def aic_ai_details(record: dict[str, Any]) -> dict[str, Any]:
    """Return useful Pro AI evidence while filtering transport/account secrets."""
    history = record.get("history") if isinstance(record.get("history"), dict) else {}
    pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
    event_rows = record.get("events") if isinstance(record.get("events"), list) else []
    evidence_rows = record.get("evidence") if isinstance(record.get("evidence"), list) else []
    latest_update = record.get("latest_update") if isinstance(record.get("latest_update"), dict) else {}
    combined = {"history": history, "pictures": pictures, "events": event_rows, "evidence": evidence_rows}
    categories = _truthy_ai_keys(combined)
    recognized_people = _recognized_people(record)
    if recognized_people:
        categories.update(("face", "person"))
    for picture in pictures:
        if not isinstance(picture, dict):
            continue
        detection = int(picture.get("detection_type") or 0)
        categories.update(family for bit, family in _DETECTION_BITS.items() if detection & bit)
    return {
        "categories": sorted(categories),
        "analysis": _safe_ai_value(combined) or {},
        "crops": [
            {
                "image_index": image_index,
                "categories": sorted(_truthy_ai_keys(item)),
                "recognized": bool(item.get("person_recog_flag")),
                "quality": item.get("crop_pic_quality"),
                "event_time": _iso(item.get("event_time")),
                "has_image": bool(_field(item, "crop_path", "cropPath", "thumb_path", "thumbPath")),
            }
            for image_index, item in enumerate(pictures[:128])
            if isinstance(item, dict)
        ],
        "evidence_items": len(evidence_rows),
        "event_items": len(event_rows),
        "latest_event_count": int(_field(latest_update, "event_count", "eventCount") or 0),
        "recognized_people": recognized_people,
    }


def _aic_record_time(history: dict[str, Any], prefix: str) -> str | None:
    """Prefer the Pro's explicit UTC epoch to its local display string."""
    fields = [f"{prefix}_utc", f"{prefix}Utc", f"{prefix}_time_millis", f"{prefix}TimeMillis",
              f"{prefix}_timestamp", f"{prefix}Timestamp", f"{prefix}_time", f"{prefix}Time"]
    for field in fields:
        value = history.get(field)
        if value is None or value == "" or isinstance(value, bool):
            continue
        if field in {f"{prefix}_utc", f"{prefix}Utc"} and value in (0, "0"):
            continue
        if field not in {f"{prefix}_time", f"{prefix}Time"} and isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value):
            value = float(value)
        try:
            timestamp = _iso(value)
        except OverflowError:
            timestamp = None
        if timestamp is not None:
            return timestamp
    return None


def aic_recording_bounds(history: dict[str, Any]) -> tuple[int, int, int] | None:
    """Only finalized, bounded retained Pro records support record-ID playback."""
    record_id = _field(history, "record_id", "recordId")
    first, last = history.get("start_utc"), history.get("end_utc")
    frames = history.get("frame_num")
    if (type(record_id) is not int or not 1 <= record_id <= 9007199254740991
            or type(history.get("write_status")) is not int or history["write_status"] != 1
            or type(first) is not int or type(last) is not int or not 1 <= last - first <= 120000
            or type(frames) is not int or not 2 <= frames <= 3600):
        return None
    return record_id, last - first, frames


def normalize_aic_event(record: dict[str, Any]) -> dict[str, Any]:
    """Normalize one joined HomeBase Pro AIC event."""
    history = record.get("history") if isinstance(record.get("history"), dict) else record
    pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
    latest_update = record.get("latest_update") if isinstance(record.get("latest_update"), dict) else {}
    latest_event = (
        latest_update.get("event")
        if isinstance(latest_update.get("event"), dict)
        else {}
    )
    ai = aic_ai_details(record)
    event_id = _token(
        "aic",
        record.get("station_sn") or history.get("station_sn") or history.get("aic_sn"),
        record.get("device_sn") or history.get("device_sn"),
        _field(history, "record_id", "recordId"),
        _field(history, "evidence_id", "evidenceId"),
        _field(history, "start_time", "startTime", "start_timestamp", "startTimestamp"),
    )
    return {
        "event_id": event_id,
        "source": "homebase_pro_aic",
        "device_name": history.get("device_name") or "Camera",
        "start": _aic_record_time(history, "start"),
        "end": _aic_record_time(history, "end"),
        "storage": _LOCAL_STORAGE_NAMES.get(_field(history, "storage_type", "storageType"), "other"),
        "video_type": _field(history, "video_type", "videoType"),
        "trigger_type": _field(history, "trigger_type", "triggerType"),
        "has_thumbnail": bool(
            _field(history, "thumb_path", "thumbPath", "snapshot_cloud", "snapshotCloud")
            or _field(
                latest_update,
                "thumb_path",
                "thumbPath",
                "snapshot_cloud",
                "snapshotCloud",
                "thumbnail_path",
                "thumbnailPath",
            )
            or _field(
                latest_event,
                "thumb_path",
                "thumbPath",
                "snapshot_cloud",
                "snapshotCloud",
                "thumbnail_path",
                "thumbnailPath",
            )
            or any(isinstance(item, dict) and _field(item, "crop_path", "cropPath", "thumb_path", "thumbPath") for item in pictures)
        ),
        "has_video": bool(aic_recording_bounds(history) or _field(history, "storage_path", "storagePath", "cloud_path", "cloudPath", "mp4_cloud", "mp4Cloud")),
        "ai_categories": ai["categories"],
        "recognized_faces": sum(1 for item in pictures if isinstance(item, dict) and item.get("person_recog_flag")),
        "recognized_people": ai["recognized_people"],
        "ai_crops": len(pictures),
        "latest_event_count": int(_field(latest_update, "event_count", "eventCount") or 0),
    }


def normalize_cloud_event(record: dict[str, Any]) -> dict[str, Any]:
    """Normalize the cloud account index without exposing transport secrets."""
    faces = record.get("ai_faces") if isinstance(record.get("ai_faces"), list) else []
    categories = _truthy_ai_keys(record.get("extra"))
    if record.get("has_human"):
        categories.add("person")
    if faces:
        categories.add("face")
    start = _iso(record.get("start_time"))
    end = _iso(record.get("end_time"))
    event_id = _token(
        "cloud",
        record.get("station_sn"),
        record.get("device_sn"),
        record.get("monitor_id"),
        record.get("start_time"),
    )
    return {
        "event_id": event_id,
        "source": "account_index",
        "station_name": record.get("station_name") or "HomeBase",
        "device_name": record.get("device_name") or "Camera",
        "start": start,
        "end": end,
        "storage": _STORAGE_NAMES.get(record.get("storage_type"), "other"),
        "video_type": record.get("video_type"),
        "viewed": bool(record.get("viewed")),
        "favorite": bool(record.get("is_favorite")),
        "has_thumbnail": bool(
            record.get("thumb_path")
            or record.get("thumbnail_path")
            or record.get("snapshot_cloud")
            or record.get("cover_path")
            or record.get("thumb_data")
        ),
        "has_video": bool(
            record.get("storage_path")
            or record.get("hevc_storage_path")
            or record.get("cloud_path")
        ),
        "ai_categories": sorted(categories),
        "recognized_faces": sum(1 for face in faces if not face.get("is_stranger")),
        "stranger_faces": sum(1 for face in faces if face.get("is_stranger")),
    }


def normalize_local_event(record: dict[str, Any]) -> dict[str, Any]:
    """Normalize one S380 local database record."""
    history = record.get("history") if isinstance(record.get("history"), dict) else record
    pictures = record.get("picture") if isinstance(record.get("picture"), list) else []
    categories: set[str] = set()
    for picture in pictures:
        detection = int(picture.get("detection_type") or 0)
        for bit, family in _DETECTION_BITS.items():
            if detection & bit:
                categories.add(family)
    event_id = _token(
        "local",
        record.get("station_sn") or history.get("station_sn"),
        record.get("device_sn") or history.get("device_sn"),
        record.get("record_id"),
        history.get("start_time"),
    )
    return {
        "event_id": event_id,
        "source": "homebase_local",
        "start": _iso(history.get("start_time")),
        "end": _iso(history.get("end_time")),
        "storage": _LOCAL_STORAGE_NAMES.get(history.get("storage_type"), "other"),
        "video_type": history.get("video_type"),
        "trigger_type": history.get("trigger_type"),
        "has_thumbnail": bool(history.get("thumb_path") or pictures),
        "has_video": bool(history.get("storage_path")),
        "ai_categories": sorted(categories),
        "recognized_faces": sum(1 for picture in pictures if picture.get("person_recog_flag")),
        "ai_crops": len(pictures),
    }


def combined_event_person_names(*events: dict[str, Any]) -> list[str]:
    """Keep names reported by either copy of the same recording."""
    names: dict[str, str] = {}
    for event in events:
        ai = event.get("ai") if isinstance(event.get("ai"), dict) else {}
        for labels in (ai.get("recognized_people"), event.get("recognized_people")):
            if not isinstance(labels, list):
                continue
            for label in labels[:64]:
                if not isinstance(label, str):
                    continue
                name = " ".join(label.split())[:128]
                if name and not re.fullmatch(r"stranger\d+|unknown|unrecognized", name, re.I):
                    names.setdefault(name.casefold(), name)
    return sorted(names.values(), key=str.casefold)[:64]


def event_merge_key(event: dict[str, Any]) -> tuple[Any, ...]:
    """Deduplicate cloud and local descriptions of the same camera event."""
    camera, start, end = event.get("device_name"), event.get("start"), event.get("end")
    if not camera or str(camera).strip().casefold() in {"camera", "unknown"} or not start or not end:
        return (event["event_id"],)
    return (camera, start, end)


def event_in_window(value: object, start: datetime, end: datetime) -> bool:
    """Keep full-table fallback rows out of a requested day unless dated inside it."""
    if not isinstance(value, str):
        return False
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        return start <= at <= end
    except (TypeError, ValueError):
        return False
