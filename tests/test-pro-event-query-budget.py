#!/usr/bin/env python3
"""Dependency-free tests for bounded HomeBase Pro history backfill."""

import ast
import base64
import asyncio
import json
from pathlib import Path
import struct
import time
from typing import Any
from datetime import datetime, timedelta, timezone


HELPER_PATH = (
    Path(__file__).resolve().parents[1]
    / "eufy-mega-ws"
    / "pro-events"
    / "pro_event_helper.py"
)
TREE = ast.parse(HELPER_PATH.read_text(encoding="utf-8"))
FUNCTION = next(
    node
    for node in TREE.body
    if isinstance(node, ast.FunctionDef) and node.name == "bounded_backfill_serials"
)
NAMESPACE: dict = {}
exec(compile(ast.Module(body=[FUNCTION], type_ignores=[]), str(HELPER_PATH), "exec"), NAMESPACE)
bounded_backfill_serials = NAMESPACE["bounded_backfill_serials"]

WIRE_FUNCTIONS = [
    node
    for node in TREE.body
    if isinstance(node, ast.FunctionDef)
    and node.name in {"build_command", "build_table_query"}
]
WIRE_NAMESPACE = {"json": json, "struct": struct, "time": time, "Any": Any, "MAX_PERSON_RECORDS": 500}
exec(
    compile(ast.Module(body=WIRE_FUNCTIONS, type_ignores=[]), str(HELPER_PATH), "exec"),
    WIRE_NAMESPACE,
)

COLLECTOR_FUNCTIONS = [
    node
    for node in TREE.body
    if isinstance(node, ast.FunctionDef)
    and node.name in {"bounded_backfill_serials", "build_command", "build_event_query", "build_table_query", "build_combined_ai_query"}
]
COLLECTOR_CLASS = next(
    node for node in TREE.body if isinstance(node, ast.ClassDef) and node.name == "EventCollector"
)
COLLECTOR_NAMESPACE = {
    "asyncio": asyncio,
    "base64": base64,
    "json": json,
    "struct": struct,
    "time": time,
    "Any": Any,
    "Oracle": object,
    "datetime": datetime,
    "timedelta": timedelta,
    "timezone": timezone,
    "MAX_IMAGE_BYTES": 10 * 1024 * 1024,
    "MAX_RESULT_RECORDS": 300,
    "MAX_PERSON_RECORDS": 500,
    "MAX_THUMBNAIL_IN_FLIGHT": 4,
    "THUMBNAIL_RESPONSE_SECONDS": 3,
    "LIVE_QUERY_BACKFILL_SERIALS": 0,
}
exec(
    compile(
        ast.Module(body=[*COLLECTOR_FUNCTIONS, COLLECTOR_CLASS], type_ignores=[]),
        str(HELPER_PATH),
        "exec",
    ),
    COLLECTOR_NAMESPACE,
)


def test_backfill_is_bounded_and_excludes_current_cameras() -> None:
    selected = bounded_backfill_serials(
        {"camera-a", "camera-b", "camera-c", "camera-d"},
        {"camera-a"},
        0,
    )
    assert selected == ["camera-b", "camera-c"]


def test_backfill_rotates_without_duplicates() -> None:
    expected = {"camera-a", "camera-b", "camera-c", "camera-d"}
    first = bounded_backfill_serials(expected, set(), 0)
    second = bounded_backfill_serials(expected, set(), 86_400)
    assert first == ["camera-a", "camera-b"]
    assert second == ["camera-b", "camera-c"]
    assert len(set(first)) == len(first)
    assert len(set(second)) == len(second)


def test_empty_or_zero_limit_backfill_is_safe() -> None:
    assert bounded_backfill_serials({"camera-a"}, {"camera-a"}, 0) == []
    assert bounded_backfill_serials({"camera-a"}, set(), 0, limit=0) == []


def test_live_query_does_not_block_on_optional_archive_backfills() -> None:
    source = HELPER_PATH.read_text(encoding="utf-8")
    assert "LIVE_QUERY_BACKFILL_SERIALS = 0" in source
    assert "LIVE_QUERY_BACKFILL_SERIALS," in source


def test_pro_helper_reads_face_roster_before_events_without_live_video() -> None:
    source = HELPER_PATH.read_text(encoding="utf-8")
    assert 'build_table_query(self.account_id, "person_basic_info"' in source
    assert '"personBasicInfoList": self.people[:MAX_PERSON_RECORDS]' in source
    assert '"liveStreamsStarted": 0' in source
    assert "ROSTER_RESPONSE_SECONDS = 3" in source
    assert "collector.skip_optional_roster()" in source


def test_late_roster_response_cannot_advance_event_query_state() -> None:
    class FakeOracle:
        def __init__(self) -> None:
            self.frames: list[bytes] = []

        def send(self, frame: bytes) -> None:
            self.frames.append(frame)

    oracle = FakeOracle()
    collector = COLLECTOR_NAMESPACE["EventCollector"](
        {
            "accountId": "account",
            "expectedDeviceSerials": [],
            "startSeconds": 1,
            "endSeconds": 2,
        },
        oracle,
    )
    collector.send_initial()
    roster_transaction = collector.roster_transaction
    collector.skip_optional_roster()
    assert collector.phase == "initial"
    assert len(oracle.frames) == 2

    collector.add_response(
        {
            "transaction": roster_transaction,
            "data": [
                {
                    "table_name": "person_basic_info",
                    "payload": [{"person_id": "1", "name": "Person"}],
                }
            ]
        }
    )
    assert collector.phase == "initial"
    assert len(oracle.frames) == 2
    assert len(collector.people) == 1

    collector.add_response({"transaction": collector.pending_transaction, "data": [{"table_name": "history_record_info", "payload": []}]})
    assert collector.phase == "initial"
    assert collector.event_read_mode == "history_table"
    collector.add_response({"transaction": collector.pending_transaction, "cmd": 10000, "data": []})
    assert collector.phase == "thumbnails"
    assert collector.done.is_set()


def test_thumbnail_reads_are_bounded_and_one_timeout_does_not_block_the_batch() -> None:
    class FakeOracle:
        def __init__(self) -> None:
            self.frames: list[bytes] = []

        def send(self, frame: bytes) -> None:
            self.frames.append(frame)

    async def exercise() -> None:
        oracle = FakeOracle()
        collector = COLLECTOR_NAMESPACE["EventCollector"](
            {
                "accountId": "account",
                "expectedDeviceSerials": [],
                "startSeconds": 1,
                "endSeconds": 2,
            },
            oracle,
        )
        collector.thumbnail_queue = [(f"camera-{index}", f"path-{index}") for index in range(6)]
        collector.send_next_thumbnail()
        assert len(oracle.frames) == 4
        assert len(collector.thumbnail_by_path) == 4
        assert len(collector.thumbnail_queue) == 2

        collector.thumbnail_timed_out("path-0")
        assert len(oracle.frames) == 5
        assert len(collector.thumbnail_by_path) == 4
        assert len(collector.thumbnail_queue) == 1

        for handle in collector.thumbnail_timeouts.values():
            handle.cancel()

    asyncio.run(exercise())


def test_observed_pro_camera_cover_is_not_excluded_by_stale_assignment_inventory():
    class FakeOracle:
        def __init__(self): self.frames = []
        def send(self, frame): self.frames.append(frame)
    async def exercise():
        oracle = FakeOracle()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({
            "accountId": "account", "expectedDeviceSerials": ["stale-inventory-camera"],
            "startSeconds": 1, "endSeconds": 10,
        }, oracle)
        collector.phase = "filters"
        collector.latest = {"observed-camera": {"record_id": 1, "thumb_path": "/observed.jpg"}}
        collector.send_next_filter_or_thumbnails()
        assert collector.thumbnail_by_path == {"/observed.jpg": "observed-camera"}
        body = json.loads(oracle.frames[0][16:])
        assert body["cmd"] == 1308 and body["payload"] == [{"file": "/observed.jpg"}]
        for timer in collector.thumbnail_timeouts.values(): timer.cancel()
        collector.thumbnail_timed_out("/observed.jpg")
        assert collector.done.is_set()
    asyncio.run(exercise())


def test_person_roster_uses_the_bounded_homebase_table_wire_shape() -> None:
    frame = WIRE_NAMESPACE["build_table_query"]("account", "person_basic_info", 7)
    assert frame[:4] == b"XZYH"
    assert struct.unpack_from("<H", frame, 4)[0] == 1350
    body = json.loads(frame[16:])
    assert body["cmd"] == 1306
    assert body["payload"]["cmd"] == 10000
    assert body["payload"]["table"] == "person_basic_info"
    assert body["payload"]["payload"]["count"] == 500


def test_stale_duplicate_and_unattributed_pro_replies_do_not_complete_a_new_read() -> None:
    class FakeOracle:
        def __init__(self): self.frames = []
        def send(self, frame): self.frames.append(frame)

    oracle = FakeOracle()
    collector = COLLECTOR_NAMESPACE["EventCollector"](
        {"accountId": "account", "startSeconds": 1, "endSeconds": 2}, oracle)
    collector.send_initial()
    old = collector.pending_transaction
    collector.skip_optional_roster()
    active = collector.pending_transaction
    assert int(active) > int(old)
    event = {"data": [{"table_name": "history_record_info", "payload": []}]}
    for transaction in [None, "unknown", old]:
        collector.add_response({**event, "transaction": transaction})
        assert not collector.done.is_set()
    # Even a late error belongs to its original request, not the active one.
    collector.add_response({"transaction": old, "mIntRet": -6001})
    assert not collector.done.is_set()
    assert collector.error is None
    collector.add_response({**event, "transaction": active})
    assert not collector.done.is_set()
    assert collector.event_read_mode == "history_table"
    fallback = collector.pending_transaction
    assert fallback != active
    collector.add_response({**event, "transaction": active})
    assert not collector.done.is_set()
    collector.add_response({"transaction": fallback, "cmd": 10000, "data": []})
    assert collector.done.is_set()
    frames = len(oracle.frames)
    collector.add_response({**event, "transaction": active})
    assert len(oracle.frames) == frames


def test_pro_history_table_fallback_accepts_flat_rows_but_rejects_late_aic() -> None:
    class FakeOracle:
        def __init__(self): self.frames = []
        def send(self, frame): self.frames.append(frame)

    async def exercise():
        oracle = FakeOracle()
        collector = COLLECTOR_NAMESPACE["EventCollector"](
            {"accountId": "account", "startSeconds": 1, "endSeconds": 2}, oracle)
        collector.send_initial()
        collector.add_response({"transaction": collector.roster_transaction, "cmd": 10000,
            "data": [{"person_id": "7", "name": "Person"}]})
        assert collector.people == [{"person_id": "7", "name": "Person"}]
        old = collector.pending_transaction
        collector.send_event_fallback()
        assert collector.event_read_mode == "history_table"
        collector.add_response({"transaction": old, "cmd": 10066, "data": []})
        assert not collector.done.is_set()
        collector.add_response({"transaction": collector.pending_transaction, "cmd": 10000,
            "data": [{"device_sn": "camera-a", "record_id": 3, "start_time": 100}]})
        assert collector.latest["camera-a"]["record_id"] == 3
        assert collector.phase == "event_people"
        collector.add_response({"transaction": collector.pending_transaction, "mIntRet": -1})
        assert collector.phase == "combined_ai"
        collector.skip_combined_ai()
        assert collector.done.is_set()
        assert collector.event_reply_timer is None

    asyncio.run(exercise())


def test_pro_wait_budgets_enclose_the_helper_instead_of_cancelling_it_early() -> None:
    root = HELPER_PATH.parents[2]
    product_tree = ast.parse((root / "custom_components/eufy_security/eufy_security_api/product.py").read_text())
    aic = next(node for node in ast.walk(product_tree)
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "database_query_aic_events")
    product_budget = next(kw.value.value for node in ast.walk(aic) if isinstance(node, ast.Call)
        for kw in node.keywords if kw.arg == "timeout")
    coordinator_tree = ast.parse((root / "custom_components/eufy_security/coordinator.py").read_text())
    search = next(node for node in ast.walk(coordinator_tree)
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "search_evidence")
    pro_budget = next(node.args[0].body.value for node in ast.walk(search)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
        and node.func.attr == "timeout" and node.args and isinstance(node.args[0], ast.IfExp))
    overall_budget = next(kw.value.value for node in ast.walk(search) if isinstance(node, ast.Call)
        for kw in node.keywords if kw.arg == "timeout")
    assert 55 < 60 < product_budget < pro_budget < overall_budget


if __name__ == "__main__":
    test_backfill_is_bounded_and_excludes_current_cameras()
    test_backfill_rotates_without_duplicates()
    test_empty_or_zero_limit_backfill_is_safe()


def test_optional_cover_budget_preserves_metadata_and_stops_pending_reads():
    async def exercise():
        sent = []
        oracle = type("FakeOracle", (), {"send": lambda self, command: sent.append(command)})()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({"accountId": "account", "startSeconds": 0, "endSeconds": 1}, oracle)
        collector.records = [{"record_id": 1, "device_sn": "camera"}]
        collector.people = [{"person_id": 7, "person_name": "Example"}]
        collector.ai_table_attempted = True  # Exercise the independent image budget.
        collector.combined_ai_attempted = True
        collector.latest = {str(i): {"record_id": i + 10, "thumb_path": f"/{i}.jpg"} for i in range(30)}
        collector.send_next_filter_or_thumbnails()
        assert len(sent) == 4 and not collector.done.is_set()
        timers = list(collector.thumbnail_timeouts.values())
        collector.finish_thumbnails()
        assert collector.done.is_set()
        assert not collector.thumbnail_queue and not collector.thumbnail_by_path
        assert all(timer.cancelled() for timer in timers)
        assert collector.thumbnail_budget_timer is None
        assert collector.records[0]["record_id"] == 1 and collector.people[0]["person_id"] == 7
        collector.send_next_thumbnail()
        assert len(sent) == 4
    asyncio.run(exercise())


def test_empty_successful_aic_reads_history_once_without_a_retry_loop():
    class FakeOracle:
        def __init__(self): self.frames=[]
        def send(self, frame): self.frames.append(frame)
    async def exercise():
        oracle=FakeOracle()
        collector=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"account","startSeconds":1,"endSeconds":2},oracle)
        collector.send_initial()
        collector.skip_optional_roster()
        aic=collector.pending_transaction
        collector.add_response({"transaction":aic,"cmd":10066,"mIntRet":0,"data":[]})
        assert collector.event_read_mode == "history_table"
        assert len(oracle.frames) == 3
        collector.add_response({"transaction":aic,"cmd":10066,"mIntRet":0,"data":[]})
        assert len(oracle.frames) == 3
        collector.add_response({"transaction":collector.pending_transaction,"cmd":10000,"data":[]})
        assert collector.done.is_set()
        assert len(oracle.frames) == 3
    asyncio.run(exercise())


def test_event_people_read_is_bounded_record_scoped_and_drops_biometrics():
    async def exercise():
        sent = []
        oracle = type("FakeOracle", (), {"send": lambda self, command: sent.append(command)})()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({"accountId": "account", "startSeconds": 0, "endSeconds": 1}, oracle)
        collector.records = [{"record_id": 123, "device_sn": "camera"}]
        collector.send_next_filter_or_thumbnails()
        assert collector.phase == "event_people"
        body = json.loads(sent[0][16:])
        assert body["payload"]["cmd"] == 10000
        assert body["payload"]["table"] == "event_person_list"
        transaction = collector.pending_transaction
        collector.add_response({"transaction": transaction, "cmd": 10000, "data": [
            {"record_id": "123", "person_id": "7", "face_template": "never forwarded"},
            {"record_id": 999, "person_id": 8},
            {"record_id": 123, "person_id": True},
            {"record_id": 123, "person_id": 7.9},
            {"person_id": 9},
        ]})
        assert collector.done.is_set()
        assert collector.ai_table_timer is None
        assert collector.result()["eventRecordList"] == [{"record_id": 123, "person_id": 7}]
        assert collector.ai_table_status == "success" and collector.ai_table_rows == 5
        collector.add_response({"transaction": transaction, "cmd": 10000, "data": [{"record_id": 123, "person_id": 8}]})
        assert len(collector.events) == 1
    asyncio.run(exercise())


def test_ignored_optional_event_people_read_preserves_records_and_rejects_late_reply():
    async def exercise():
        oracle = type("FakeOracle", (), {"send": lambda self, command: None})()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({"accountId": "account", "startSeconds": 0, "endSeconds": 1}, oracle)
        collector.records = [{"record_id": 123, "device_sn": "camera"}]
        collector.send_next_filter_or_thumbnails()
        transaction = collector.pending_transaction
        collector.skip_event_people()
        assert collector.phase == "combined_ai"
        collector.skip_combined_ai()
        assert collector.done.is_set() and collector.error is None
        assert collector.ai_table_status == "timed_out"
        assert collector.result()["record_list"] == collector.records
        assert collector.ai_table_timer is None
        collector.add_response({"transaction": transaction, "data": [{"record_id": 123, "person_id": 7}]})
        assert collector.events == []
    asyncio.run(exercise())


def test_pro_data_uri_cover_is_forwarded_as_canonical_validated_base64():
    async def exercise():
        oracle = type("FakeOracle", (), {"send": lambda self, command: None})()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({"accountId": "account", "startSeconds": 0, "endSeconds": 1}, oracle)
        image = b"\xff\xd8\xff" + b"x" * 1200
        encoded = base64.b64encode(image).decode("ascii")
        collector.latest = {"camera": {"record_id": 1, "thumb_path": "/stored"}}
        collector.thumbnail_by_path = {"/stored": "camera"}
        collector.add_thumbnail(json.dumps({"file": "/stored", "content": "data:image/jpeg;base64,\n" + encoded}).encode())
        value = collector.result()["record_list"][0]["thumb_data"]
        assert value == encoded and base64.b64decode(value, validate=True) == image
        assert collector.thumbnail_images == 1
    asyncio.run(exercise())


def test_rejected_person_table_uses_one_ai_page_and_keeps_record_scoped_names_only():
    async def exercise():
        sent = []
        oracle = type("FakeOracle", (), {"send": lambda self, cmd: sent.append(cmd)})()
        collector = COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"a","startSeconds":1795996800,"endSeconds":1796515200}, oracle)
        collector.records = [{"record_id":123,"device_sn":"camera"}]
        collector.send_next_filter_or_thumbnails()
        old = collector.pending_transaction
        collector.add_response({"transaction":old,"cmd":10000,"mIntRet":-1})
        assert collector.phase == "combined_ai"
        wire = json.loads(sent[-1][16:])["payload"]
        assert wire["cmd"] == 10011 and wire["payload"]["count"] == 100
        assert wire["payload"]["need_ai"] == 1 and wire["payload"]["start_date"] == "20261206"
        tx = collector.pending_transaction
        collector.add_response({"transaction":tx,"cmd":10011,"data":[
            {"table_name":"history_record_info","payload":[{"record_id":124,"device_sn":"camera","start_utc":1796515100000}]},
            {"table_name":"event_record_info","payload":[{"record_id":"124","person_id":"7","face_template":"secret"},{"record_id":999,"person_id":8}]},
            {"table_name":"face_feature_info","payload":[{"record_id":124,"person_id":9,"feature":"secret"}]},
            {"table_name":"person_basic_info","payload":[{"person_id":7,"name":"Alice"}]},
        ]})
        while collector.phase == "combined_ai":
            collector.add_response({"transaction":collector.pending_transaction,"cmd":10011,"data":[]})
        assert collector.done.is_set() and collector.combined_ai_status == "success"
        assert collector.result()["eventRecordList"] == [{"record_id":124,"person_id":7}]
        assert len(collector.result()["record_list"]) == 2
        assert "secret" not in json.dumps(collector.result())
        collector.add_response({"transaction":old,"cmd":10000,"data":[{"record_id":123,"person_id":8}]})
        assert len(sent) == 8 and len(collector.events) == 1
    asyncio.run(exercise())


def test_combined_ai_timeout_preserves_prior_records_and_never_retries():
    async def exercise():
        sent=[]
        oracle=type("FakeOracle",(),{"send":lambda self,cmd:sent.append(cmd)})()
        collector=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"a","startSeconds":1,"endSeconds":2},oracle)
        collector.records=[{"record_id":123,"device_sn":"camera"}]
        collector.send_next_filter_or_thumbnails()
        collector.skip_event_people()
        tx=collector.pending_transaction
        collector.skip_combined_ai()
        assert collector.done.is_set() and collector.combined_ai_status == "timed_out"
        assert collector.ai_table_timer is None and len(sent)==2
        collector.add_response({"transaction":tx,"cmd":10011,"data":[]})
        assert collector.result()["record_list"] == [{"record_id":123,"device_sn":"camera"}]
        assert len(sent)==2
    asyncio.run(exercise())


def test_late_roster_does_not_steal_combined_ai_transaction():
    async def exercise():
        oracle=type("FakeOracle",(),{"send":lambda self,cmd:None})()
        collector=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"a","startSeconds":1,"endSeconds":2},oracle)
        collector.roster_transaction="earlier-roster"
        collector.records=[{"record_id":1,"device_sn":"camera"}]
        collector.ai_table_attempted=True
        collector.send_next_filter_or_thumbnails()
        tx=collector.pending_transaction
        collector.add_response({"transaction":"earlier-roster","cmd":10000,"data":[{"person_id":7,"name":"Alice"}]})
        assert collector.pending_transaction==tx and collector.phase=="combined_ai"
        assert collector.people==[{"person_id":7,"name":"Alice"}]
        collector.add_response({"transaction":tx,"cmd":10011,"mIntRet":-1})
        assert collector.done.is_set() and collector.combined_ai_status=="rejected"
    asyncio.run(exercise())


def test_combined_history_is_daily_newest_first_and_uses_one_deadline():
    async def exercise():
        sent=[]
        oracle=type("FakeOracle",(),{"send":lambda self,cmd:sent.append(cmd)})()
        c=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"a","stationSn":"hub","startSeconds":1796342400,"endSeconds":1796515200},oracle)
        c.records=[{"record_id":1,"device_sn":"camera"}]
        c.ai_table_attempted=True
        c.send_next_filter_or_thumbnails()
        deadline=c.ai_table_timer
        days=[]
        while c.phase=="combined_ai":
            wire=json.loads(sent[-1][16:])["payload"]["payload"]
            assert wire["start_date"]==wire["end_date"]
            days.append(wire["start_date"])
            assert c.ai_table_timer is deadline
            c.add_response({"transaction":c.pending_transaction,"cmd":10011,"data":[{"table_name":"history_record_info","payload":[{"record_id":999,"device_sn":"hub"}]}]})
        assert days==["20261206","20261205","20261204"]
        assert c.done.is_set() and deadline.cancelled()
        assert all(r["device_sn"]!="hub" for r in c.result()["record_list"])
    asyncio.run(exercise())


def test_native_calendar_ai_query_returns_records_when_whole_table_is_empty():
    async def run():
        oracle=type("Oracle",(),{"frames":[],"send":lambda self,frame:self.frames.append(frame)})()
        c=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"synthetic","startSeconds":1,"endSeconds":2,"_nativeCombinedFirst":True},oracle)
        c.send_initial()
        c.add_response({"cmd":10000,"transaction":c.roster_transaction,"data":[{"person_id":7,"name":"Synthetic"}]})
        wire=json.loads(oracle.frames[-1][16:])["payload"]
        assert c.phase=="combined_ai" and wire["cmd"]==10011
        c.add_response({"cmd":10011,"transaction":c.pending_transaction,"data":[{"table_name":"history_record_info","payload":[{"record_id":1,"device_sn":"synthetic-camera","start_time":1,"person_id":7}]}]})
        assert len(c.records)==1 and c.people[0]["name"]=="Synthetic"
        assert c.events==[{"record_id":1,"person_id":7}]
        if c.phase=="event_people": c.add_response({"cmd":10000,"transaction":c.pending_transaction,"data":[]})
        assert c.done.is_set()
        assert all(json.loads(frame[16:])["payload"]["cmd"]!=10066 for frame in oracle.frames)
    asyncio.run(run())


def test_native_empty_calendar_query_falls_back_once_to_bounded_whole_table():
    async def run():
        oracle=type("Oracle",(),{"frames":[],"send":lambda self,frame:self.frames.append(frame)})()
        c=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"synthetic","startSeconds":1,"endSeconds":2,"_nativeCombinedFirst":True},oracle)
        c.phase="initial";c.send_event_initial()
        c.add_response({"cmd":10011,"transaction":c.pending_transaction,"data":[]})
        assert c.event_read_mode=="history_table"
        wire=json.loads(oracle.frames[-1][16:])["payload"]
        assert wire["cmd"]==10000 and wire["table"]=="history_record_info"
        c.add_response({"cmd":10000,"transaction":c.pending_transaction,"data":[]})
        assert c.done.is_set() and len(oracle.frames)==2
    asyncio.run(run())


def test_native_calendar_timeout_keeps_the_existing_table_fallback():
    async def run():
        oracle=type("Oracle",(),{"frames":[],"send":lambda self,frame:self.frames.append(frame)})()
        c=COLLECTOR_NAMESPACE["EventCollector"]({"accountId":"synthetic","startSeconds":1,"endSeconds":2,"_nativeCombinedFirst":True},oracle)
        c.phase="initial";c.send_event_initial();c.skip_combined_ai()
        assert c.combined_ai_status=="timed_out" and c.event_read_mode=="history_table"
        c.add_response({"cmd":10000,"transaction":c.pending_transaction,"data":[]})
        assert c.done.is_set() and len(oracle.frames)==2
    asyncio.run(run())
