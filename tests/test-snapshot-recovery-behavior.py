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
            search_evidence=search,evidence_thumbnail=thumbnail,_targeted_snapshot_refresh_at={},_evidence_video_cache={},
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


def test_saved_images_never_reuse_a_different_cameras_serial_or_hub_channel():
    async def exercise():
        ns = dict(asyncio=asyncio, datetime=datetime, timedelta=timedelta, timezone=timezone,
                  product_snapshot_bytes=lambda device: device.properties.get("picture", {}).get("data"),
                  snapshot_source_has_capture_time=lambda _: True,
                  snapshot_dimensions=lambda image: (1920, 1080) if image == b"native" else (288, 162))
        extract("custom_components/eufy_security/snapshot.py", "evidence_identity", ns)
        refresh = extract("custom_components/eufy_security/coordinator.py", "_refresh_latest_snapshots_unlocked", ns)
        now = datetime.fromisoformat("2026-12-10T15:06:08.028000+00:00")
        events = [
            {"event_id": "west", "device_name": "Backyard east"},
            {"event_id": "other_channel", "device_name": "Backyard east"},
            {"event_id": "other_station", "device_name": "Backyard east"},
            {"event_id": "legacy", "device_name": "Back patio"},
        ]
        for event in events:
            event.update(thumbnail_url="/saved", start=now.isoformat())

        def device(serial, name, station, channel):
            return SimpleNamespace(
                serial_no=serial, name=name, is_camera=True,
                properties={"stationSerialNumber": station, "channel": channel},
                image_last_updated=None, notify_state_update=lambda: None,
            )

        east = device("east", "Backyard east", "hub", 1)
        west = device("west", "Backyard west", "hub", 2)
        patio = device("patio", "Back patio", "hub", 3)
        reads = []

        async def search(**_):
            return {"events": events, "warnings": []}

        async def thumbnail(event_id):
            reads.append(event_id)
            return event_id.encode(), "image/jpeg"

        coordinator = SimpleNamespace(
            devices={camera.serial_no: camera for camera in (east, west, patio)},
            hass=SimpleNamespace(loop=SimpleNamespace(time=lambda: 0)),
            search_evidence=search, evidence_thumbnail=thumbnail,
            _evidence_records={
                "west": {"device_sn": "west", "station_sn": "hub", "channel": 2},
                "other_channel": {"station_sn": "hub", "channel": 7},
                "other_station": {"station_sn": "different-hub"},
                "legacy": {"station_sn": "hub"},
            },
            _snapshot_name=lambda name: (name or "").lower(),
            _device_channel=lambda camera: camera.properties["channel"],
            _targeted_snapshot_refresh_at={}, _last_snapshot_event_ids={}, _evidence_video_cache={},
            _valid_snapshot=bool, _schedule_snapshot_cache_write=lambda: None,
            async_set_updated_data=lambda _: None, data={},
        )
        result = await refresh(coordinator, source="latest", recover_missing=False)
        assert result["updated"] == 2
        assert reads == ["west", "legacy"]
        assert "picture" not in east.properties
        assert west.properties["picture"]["data"] == b"west"
        assert patio.properties["picture"]["data"] == b"legacy"

        offsets = []

        async def saved_frame(clip, *, offset_seconds):
            assert clip == b"validated saved clip"
            offsets.append(offset_seconds)
            return b"native"

        # A legacy name match cannot opt into clip extraction. The exact
        # camera record may replace its same-event thumbnail with native pixels.
        coordinator._recording_still = saved_frame
        coordinator._evidence_video_cache["legacy"] = b"validated saved clip"
        assert (await refresh(coordinator, source="latest", recover_missing=False))["updated"] == 0
        coordinator._evidence_records["legacy"] = {
            "source": "aic", "record": {"device_sn": "patio", "station_sn": "hub", "channel": 3},
        }
        capture = now + timedelta(seconds=4.917)
        patio.image_last_updated = capture
        patio.snapshot_source = "disk_cache:push_motion"
        assert (await refresh(coordinator, source="latest", recover_missing=False))["updated"] == 0
        events[-1]["end"] = (now + timedelta(seconds=300.001)).isoformat()
        assert (await refresh(coordinator, source="latest", recover_missing=False))["updated"] == 0
        events[-1]["end"] = "2026-12-10T15:06:24.008000+00:00"
        for start_delta, end_delta in [(3, 7), (4.917, 6), (2, 4.917)]:
            events.append({
                "event_id": "conflict",
                "start": (now + timedelta(seconds=start_delta)).isoformat(),
                "end": (now + timedelta(seconds=end_delta)).isoformat(),
            })
            coordinator._evidence_records["conflict"] = coordinator._evidence_records["legacy"]
            assert (await refresh(coordinator, source="latest", recover_missing=False))["updated"] == 0
            events.pop()
        assert offsets == []
        reads.clear()
        result = await refresh(coordinator, source="latest", recover_missing=False)
        assert result["updated"] == 1
        assert reads == []
        assert patio.properties["picture"]["data"] == b"native"
        assert patio.image_last_updated == capture
        assert offsets == [4.917]

    asyncio.run(exercise())
