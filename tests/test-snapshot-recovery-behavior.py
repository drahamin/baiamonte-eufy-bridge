"""Exercise bounded recovery selection against the actual coordinator method."""
import ast
import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]


def extract(path, name, ns):
    node = next(n for n in ast.walk(ast.parse((ROOT / path).read_text()))
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name)
    node.decorator_list = []
    exec(compile(ast.Module(body=[node], type_ignores=[]), path, "exec"), ns)
    return ns[name]


def test_recovery_uses_capture_time_and_preserves_cooldown_and_last_frame():
    async def exercise():
        ns = dict(asyncio=asyncio, datetime=datetime, timedelta=timedelta, timezone=timezone,
                  is_valid_snapshot=lambda b: b == b"image",
                  product_snapshot_bytes=lambda d: d.picture,
                  WebSocketConnectionException=ConnectionError)
        snapshot_module = "custom_components/eufy_security/snapshot.py"
        extract(snapshot_module, "snapshot_source_has_capture_time", ns)
        extract(snapshot_module, "snapshot_needs_recovery", ns)
        refresh = extract("custom_components/eufy_security/coordinator.py", "_refresh_latest_snapshots_unlocked", ns)
        now = datetime.now(timezone.utc)
        def device(serial, station, date, picture=b"image", source="account_index"):
            return SimpleNamespace(serial_no=serial, name=serial, is_camera=True,
                image_last_updated=date, snapshot_source=source, picture=picture,
                properties={"stationSerialNumber": station})
        devices = {
            "old": device("old", "hb", now-timedelta(days=2)),
            "undated": device("undated", "hb", None),
            "missing": device("missing", "pro", None, b""),
            "recent_capture": device("recent_capture", "hb", now, source="explicit_live_capture"),
            "recent_push": device("recent_push", "hb", now, source="push_event"),
            "restored_push": device("restored_push", "hb", now, source="disk_cache:push_event"),
        }
        calls, active, maximum = [], {}, {}
        async def search(**kwargs):
            calls.append(kwargs)
            station = kwargs.get("station_serial")
            if station:
                active[station] = active.get(station, 0)+1
                maximum[station] = max(maximum.get(station, 0), active[station])
                await asyncio.sleep(0.001)
                active[station] -= 1
            if kwargs.get("device_serial") == "recent_push":
                raise asyncio.TimeoutError
            return {"events": [], "warnings": []}
        coordinator = SimpleNamespace(devices=devices,
            stations={"hb": SimpleNamespace(model="T8030"), "pro": SimpleNamespace(model="T9000")},
            hass=SimpleNamespace(loop=SimpleNamespace(time=lambda: 60)), search_evidence=search,
            _targeted_snapshot_refresh_at={}, _evidence_records={}, _last_snapshot_event_ids={},
            _snapshot_name=lambda n: n.lower(), _valid_snapshot=lambda b: b == b"image",
            _device_channel=lambda d: None)
        result = await refresh(coordinator, source="latest", recover_missing=True)
        assert result["targeted_queries"] == 5
        targeted = [c for c in calls if c.get("device_serial")]
        assert {c["device_serial"] for c in targeted} == {
            "old", "undated", "missing", "recent_push", "restored_push",
        }
        assert all(c["days"] == 365 and c["max_results"] == 20 for c in targeted)
        assert next(c for c in targeted if c["device_serial"] == "missing")["source"] == "cloud"
        assert maximum["hb"] == 1
        assert result["scheduled_live_captures"] == 0
        assert result["warnings"] == ["targeted snapshot: TimeoutError"]
        assert result["updated"] == 0
        assert devices["recent_push"].picture == b"image"
        assert devices["recent_push"].image_last_updated == now
        assert devices["recent_push"].snapshot_source == "push_event"
        calls.clear()
        again = await refresh(coordinator, source="latest", recover_missing=True)
        assert again["targeted_queries"] == 0
        assert len(calls) == 1
    asyncio.run(exercise())


def test_saved_stills_require_consistent_identity_or_a_unique_exact_name():
    async def exercise():
        ns = dict(asyncio=asyncio, datetime=datetime, timezone=timezone,
                  product_snapshot_bytes=lambda device: device.picture,
                  snapshot_source_has_capture_time=lambda _: True)
        extract("custom_components/eufy_security/snapshot.py", "evidence_identity", ns)
        refresh = extract("custom_components/eufy_security/coordinator.py", "_refresh_latest_snapshots_unlocked", ns)
        now = datetime.now(timezone.utc)
        devices = {
            serial: SimpleNamespace(serial_no=serial, name=name, is_camera=True, picture=b"old",
                image_last_updated=None, properties={"stationSerialNumber": "hub", "channel": channel},
                notify_state_update=lambda: None)
            for serial, name, channel in [
                ("east", "Backyard East", 1), ("west", "Backyard West", 2),
                ("back", "Backyard", 3), ("drive", "Driveway", 4),
                ("shed1", "Shed", 5), ("shed2", "Shed", 6),
                ("office", "Office Doorbell", 7), ("side1", "Side Entry", 8),
                ("side2", "Side Gate", 8),
            ]
        }
        records = {
            "wrong_station": {"device_sn": "west", "station_sn": "other", "channel": 2},
            "wrong_channel": {"device_sn": "east", "station_sn": "hub", "channel": 2},
            "exact_west": {"device_sn": "west", "station_sn": "hub", "channel": 2},
            "named_back": {},
            "ambiguous": {},
            "partial": {},
            "doorbell": {"device_sn": "other-doorbell"},
            "channel_drive": {"station_sn": "hub", "channel": 4},
            "shared_channel": {"station_sn": "hub", "channel": 8},
        }
        events = [
            {"event_id": key, "device_name": name, "thumbnail_url": f"/protected/{key}", "start": now.isoformat()}
            for key, name in [
                ("wrong_station", "Backyard West"), ("wrong_channel", "Backyard East"),
                ("exact_west", "Backyard"), ("named_back", "Backyard"),
                ("ambiguous", "Shed"), ("partial", "East"), ("doorbell", "Old Doorbell"),
                ("channel_drive", "Previous driveway name"), ("shared_channel", "Side Entry"),
            ]
        ]
        downloaded = []

        async def search(**kwargs):
            return {"events": events}

        async def thumbnail(key):
            downloaded.append(key)
            return b"new", "image/jpeg"

        coordinator = SimpleNamespace(
            devices=devices, stations={}, hass=SimpleNamespace(loop=asyncio.get_running_loop()),
            search_evidence=search, evidence_thumbnail=thumbnail, _evidence_records=records,
            _targeted_snapshot_refresh_at={}, _last_snapshot_event_ids={},
            _snapshot_name=lambda name: (name or "").lower(), _valid_snapshot=lambda _: True,
            _device_channel=lambda device: device.properties["channel"],
            _schedule_snapshot_cache_write=lambda: None, async_set_updated_data=lambda _: None, data={},
        )
        result = await refresh(coordinator, source="latest", recover_missing=False)
        assert set(downloaded) == {"exact_west", "named_back", "channel_drive"}
        assert result["updated"] == 3
        assert result["matched_by_serial"] == result["matched_by_channel"] == result["matched_by_name"] == 1
        assert all(devices[key].image_last_updated is None for key in ("east", "shed1", "shed2", "office", "side1", "side2"))

    asyncio.run(exercise())


def test_rejected_thumbnail_does_not_abort_other_camera_updates():
    async def exercise():
        class Rejected(Exception): pass
        ns = dict(asyncio=asyncio, datetime=datetime, timedelta=timedelta, timezone=timezone,
                  product_snapshot_bytes=lambda d: d.picture,
                  snapshot_source_has_capture_time=lambda _:True,
                  FailedCommandException=Rejected, WebSocketConnectionException=ConnectionError,
                  aiohttp=SimpleNamespace(ClientError=OSError))
        refresh = extract("custom_components/eufy_security/coordinator.py", "_refresh_latest_snapshots_unlocked", ns)
        now = datetime.now(timezone.utc)
        old = now-timedelta(days=2)
        events = [{"event_id": key,"thumbnail_url": "/protected/"+key,"start": now.isoformat()} for key in ["bad","good"]]
        devices = {key: SimpleNamespace(serial_no=key,name=key,is_camera=True,picture=b"old",
            image_last_updated=old,snapshot_source="explicit_live_capture",properties={}) for key in ["bad","good"]}
        notified, persisted = [], []
        for key, device in devices.items():
            device.properties["picture"] = {"data": b"old", "type": {"mime": "image/jpeg"}}
            device.notify_state_update=lambda key=key: notified.append(key)
        ns["evidence_identity"] = lambda retained: (retained["serial"],None,None)
        async def search(**kwargs): return {"events":events,"warnings":[]}
        async def thumbnail(key):
            if key == "bad": raise Rejected("device_not_supported")
            return b"new", "image/jpeg"
        c = SimpleNamespace(devices=devices,stations={},hass=SimpleNamespace(loop=SimpleNamespace(time=lambda:60)),
            search_evidence=search,evidence_thumbnail=thumbnail,_targeted_snapshot_refresh_at={},
            _evidence_records={key:{"serial":key} for key in devices},_last_snapshot_event_ids={},
            _snapshot_name=lambda n:(n or "").lower(),_valid_snapshot=lambda b:b in [b"old",b"new"],
            _device_channel=lambda d:None,_schedule_snapshot_cache_write=lambda:persisted.append(True),
            async_set_updated_data=lambda _:None,data={})
        result=await refresh(c,source="latest",recover_missing=False)
        assert result["updated"] == 1 and result["thumbnail_failures"] == 1
        assert notified == ["good"] and persisted
        assert devices["bad"].image_last_updated == old
        assert devices["bad"].snapshot_source == "explicit_live_capture"
        assert devices["bad"].properties["picture"]["data"] == b"old"
        assert devices["good"].image_last_updated == now
        assert devices["good"].properties["picture"]["data"] == b"new"
    asyncio.run(exercise())


def test_rejected_pro_image_candidate_falls_through_to_next_picture():
    async def exercise():
        from unittest.mock import AsyncMock
        class Rejected(Exception): pass
        ns=dict(asyncio=asyncio,FailedCommandException=Rejected,WebSocketConnectionException=ConnectionError,
            aiohttp=SimpleNamespace(ClientError=OSError),decode_inline_snapshot=lambda _:b"",
            aic_thumbnail_sources=lambda record:[record])
        thumb=extract("custom_components/eufy_security/coordinator.py","evidence_thumbnail",ns)
        download=AsyncMock(side_effect=[Rejected("device_not_supported"),{"data":b"image","type":{"mime":"image/jpeg"}}])
        record={"station_sn":"pro","thumb_path":"/missing.jpg","crop_path":"/present.jpg"}
        c=SimpleNamespace(_evidence=lambda _: ("aic",record),_valid_snapshot=lambda b:b==b"image",
            _record_field=lambda row,*names:next((row[n] for n in names if row.get(n)),None),
            _buffer_bytes=lambda value:value,stations={"pro":SimpleNamespace(download_image=download)})
        c._download_evidence_image=lambda station,file,**kwargs:station.download_image(file)
        assert await thumb(c,"event") == (b"image","image/jpeg")
        assert download.await_count == 2
    asyncio.run(exercise())


def test_table_fallback_retains_real_dates_and_excludes_other_days():
    ns=dict(datetime=datetime,timezone=timezone)
    within=extract("custom_components/eufy_security/evidence.py","event_in_window",ns)
    start=datetime(2026,11,20,tzinfo=timezone.utc)
    end=datetime(2026,11,21,tzinfo=timezone.utc)
    assert within("2026-11-20T12:00:00Z",start,end)
    assert within("2026-11-20T12:00:00",start,end)
    assert not within("2026-10-20T12:00:00Z",start,end)
    assert not within("2026-11-22T12:00:00Z",start,end)
    assert not within(None,start,end)
    assert not within("invalid",start,end)


def test_exact_pro_thumbnails_queue_with_their_own_budget_and_keep_newer_stills():
    async def exercise():
        from contextlib import asynccontextmanager
        from contextvars import ContextVar

        budget = ContextVar("thumbnail_budget")
        observed = {}
        first_started = asyncio.Event()
        release_first = asyncio.Event()
        cloud_persisted = asyncio.Event()

        @asynccontextmanager
        async def track_timeout(seconds):
            token = budget.set(seconds)
            try:
                yield
            finally:
                budget.reset(token)

        async_api = SimpleNamespace(
            timeout=track_timeout, Lock=asyncio.Lock, Semaphore=asyncio.Semaphore,
            create_task=asyncio.create_task, as_completed=asyncio.as_completed,
            gather=asyncio.gather, TimeoutError=asyncio.TimeoutError,
        )
        ns = dict(
            asyncio=async_api, datetime=datetime, timezone=timezone,
            product_snapshot_bytes=lambda device: device.properties["picture"]["data"],
            snapshot_source_has_capture_time=lambda _: True,
            evidence_identity=lambda retained: (retained["serial"], retained["station"], None),
            FailedCommandException=RuntimeError, WebSocketConnectionException=ConnectionError,
            aiohttp=SimpleNamespace(ClientError=OSError),
        )
        refresh = extract("custom_components/eufy_security/coordinator.py", "_refresh_latest_snapshots_unlocked", ns)
        now = datetime.now(timezone.utc)
        old = now - timedelta(days=2)
        devices = {}
        for name, station in (("first", "pro"), ("second", "pro"), ("cloud", "s380")):
            devices[name] = SimpleNamespace(
                serial_no=name, name=name, is_camera=True, image_last_updated=old,
                snapshot_source="push_event", properties={
                    "stationSerialNumber": station, "picture": {"data": b"old"},
                },
                notify_state_update=cloud_persisted.set if name == "cloud" else lambda: None,
            )
        events = [{"event_id": key, "thumbnail_url": "/protected/" + key, "start": now.isoformat()} for key in devices]
        retained = {key: {"serial": key, "station": device.properties["stationSerialNumber"]}
                    for key, device in devices.items()}

        async def search(**_):
            return {"events": events, "warnings": []}

        async def thumbnail(key):
            observed[key] = budget.get()
            if key == "first":
                first_started.set()
                await release_first.wait()
            return b"saved event", "image/jpeg"

        coordinator = SimpleNamespace(
            devices=devices, stations={"pro": SimpleNamespace(model="T9000"), "s380": SimpleNamespace(model="T8030")},
            search_evidence=search, evidence_thumbnail=thumbnail, _evidence_records=retained,
            _last_snapshot_event_ids={}, hass=SimpleNamespace(loop=asyncio.get_running_loop()),
            _targeted_snapshot_refresh_at={}, _device_channel=lambda _: None,
            _snapshot_name=lambda s: s, _valid_snapshot=lambda b: bool(b),
            _schedule_snapshot_cache_write=lambda: None, async_set_updated_data=lambda _: None, data={},
        )
        refresh_task = asyncio.create_task(refresh(coordinator, source="latest", recover_missing=False))
        try:
            await asyncio.wait_for(asyncio.gather(first_started.wait(), cloud_persisted.wait()), timeout=1)
            assert observed == {"first": 100, "cloud": 8}
            assert devices["cloud"].properties["picture"]["data"] == b"saved event"
            devices["first"].image_last_updated = now + timedelta(seconds=5)
            devices["first"].properties["picture"]["data"] = b"newer push event"
        finally:
            release_first.set()
            result = await asyncio.wait_for(refresh_task, timeout=1)
        assert observed == {"first": 100, "cloud": 8, "second": 100}
        assert result["updated"] == 2 and result["unchanged"] == 1 and result["thumbnail_failures"] == 0
        assert result["scheduled_live_captures"] == 0
        assert devices["first"].properties["picture"]["data"] == b"newer push event"
        assert devices["second"].properties["picture"]["data"] == b"saved event"

    asyncio.run(exercise())
