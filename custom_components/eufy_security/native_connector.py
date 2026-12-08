"""Bounded, private-data-free native evidence connector outcomes."""
from datetime import datetime, timezone


def connector_info(value):
    if not isinstance(value, dict) or not isinstance(value.get("transport"),str) or value.get("transport") not in {"native", "web"}:
        return {}
    result={"transport":value["transport"],"fallback_used":value["transport"]=="web" and value.get("fallback_used") is True}
    for key,allowed in {
        "mode":{"auto","native","web","unknown"},
        "roster_status":{"loaded","empty","not_returned"},
        "history_read":{"aic","combined_ai","history_table","unknown"},
        "combined_ai":{"success","rejected","timed_out","not_queried","unknown"},
        "event_people":{"success","rejected","timed_out","not_queried","unknown"},
    }.items():
        candidate=value.get(key)
        if isinstance(candidate,str) and candidate in allowed: result[key]=candidate
    milliseconds=value.get("read_ms")
    if type(milliseconds) is int and 0<=milliseconds<=60000: result["read_ms"]=milliseconds
    return result


def successful_read_time(value):
    if not isinstance(value,str): return None
    try:
        result=datetime.fromisoformat(value)
        if result.tzinfo is None or result>datetime.now(timezone.utc): return None
        return result
    except ValueError: return None
