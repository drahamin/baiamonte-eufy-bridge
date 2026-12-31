"""Behavioral checks for capture cleanup and durable-write ordering."""
import ast
import asyncio
import importlib.util
import logging
import contextlib
import pytest
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import MethodType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

ROOT = Path(__file__).resolve().parents[1]
snapshot_spec = importlib.util.spec_from_file_location(
    "snapshot_helpers", ROOT / "custom_components/eufy_security/snapshot.py"
)
snapshot_helpers = importlib.util.module_from_spec(snapshot_spec)
snapshot_spec.loader.exec_module(snapshot_helpers)
FRESH = b"\xff\xd8\xff" + b"f" * 1500
OLD = b"\xff\xd8\xff" + b"o" * 1500


def method(path, name, namespace):
    namespace.setdefault("Callable", Callable)
    for helper in ("background_capture_has_power", "snapshot_capture_interval", "snapshot_dimensions"):
        namespace.setdefault(helper, getattr(snapshot_helpers, helper))
    namespace.setdefault("_LOGGER", logging.getLogger("test-capture"))
    tree = ast.parse((ROOT / path).read_text())
    node = next(n for n in ast.walk(tree)
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name)
    node.decorator_list = []
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(path), "exec"), namespace)
    return namespace[name]


@pytest.mark.parametrize("frames", [[FRESH], [b"", FRESH], [b"invalid", FRESH], [None, FRESH]])
def test_capture_publishes_and_commits_after_cleanup_replays_old_picture(frames):
    async def exercise():
        status = SimpleNamespace(IDLE="idle", STREAMING="streaming")
        ffmpeg = SimpleNamespace(async_get_image=AsyncMock(side_effect=frames))
        namespace = dict(asyncio=asyncio, contextlib=contextlib, datetime=datetime,
            timedelta=timedelta, timezone=timezone, ffmpeg=ffmpeg, StreamStatus=status,
            STREAM_START_TIMEOUT_SECONDS=1, STREAM_TIMEOUT_SECONDS=1, FailedCommandException=RuntimeError,
            WebSocketConnectionException=ConnectionError, is_valid_snapshot=lambda b: b == FRESH)
        capture = method("custom_components/eufy_security/camera.py", "async_refresh_stale_snapshot", namespace)
        product = SimpleNamespace(commands=["start_livestream", "stop_livestream"],
            image_last_updated=datetime(2026, 1, 1, tzinfo=timezone.utc),
            properties={"picture": {"data": OLD}}, stream_status=status.IDLE,
            notify_state_update=lambda: None)
        order = []
        async def start():
            product.stream_status = status.STREAMING
            return True
        async def stop():
            order.append("cleanup")
            product.stream_status = status.IDLE
            product.properties["picture"] = {"data": OLD}
        async def persist(value):
            assert value.properties["picture"]["data"] == FRESH
            assert value.stream_status == status.IDLE
            await asyncio.sleep(0)
            order.append("persisted")
            return True
        product.start_livestream = start
        product.stop_livestream = stop
        class Camera:
            @property
            def is_streaming(self): return product.stream_status == status.STREAMING
        camera = Camera()
        camera.product, camera.hass = product, object()
        camera._last_image = OLD
        camera._commit_snapshot_capture = MethodType(method("custom_components/eufy_security/camera.py", "_commit_snapshot_capture", namespace), camera)
        camera._scheduled_snapshot_lock = asyncio.Lock()
        camera.coordinator = SimpleNamespace(async_persist_snapshot_capture=persist)
        camera.stream_source = AsyncMock(return_value="test-source")
        camera.async_update_token = lambda: order.append("token")
        camera.async_write_ha_state = lambda: order.append("published")
        assert await capture(camera, force=True)
        assert ffmpeg.async_get_image.await_count == len(frames)
        assert order == ["cleanup", "persisted", "token", "published"]
        assert product.properties["picture"]["data"] == FRESH
        assert product.snapshot_source == "explicit_live_capture"
    asyncio.run(exercise())


def test_capture_commit_waits_for_bytes_and_time_and_rejects_stale_or_retired_products():
    async def exercise():
        namespace = dict(asyncio=asyncio, product_snapshot_bytes=lambda d: d.picture_bytes)
        commit = method("custom_components/eufy_security/coordinator.py", "async_persist_snapshot_capture", namespace)
        now = datetime.now(timezone.utc)
        product = SimpleNamespace(serial_no="camera", picture_bytes=FRESH, image_last_updated=now)
        stored = [None]
        async def write():
            await asyncio.sleep(0.01)
            stored[0] = (FRESH, {"updated_at": now.isoformat()})
        coordinator = SimpleNamespace(devices={"camera": product},
            _valid_snapshot=lambda b: b == FRESH, _snapshot_cache_dir="test-dir",
            _snapshot_cache_key=lambda serial: serial,
            _read_snapshot_record=lambda *_args: stored[0])
        def schedule(): coordinator._snapshot_cache_task = asyncio.create_task(write())
        coordinator._schedule_snapshot_cache_write = schedule
        assert await commit(coordinator, product)
        coordinator._schedule_snapshot_cache_write = lambda: setattr(coordinator,
            "_snapshot_cache_task", asyncio.create_task(asyncio.sleep(0)))
        stored[0] = (OLD, {"updated_at": now.isoformat()})
        assert not await commit(coordinator, product)
        stored[0] = (FRESH, {"updated_at": "old"})
        assert not await commit(coordinator, product)
        coordinator.devices["camera"] = object()
        assert not await commit(coordinator, product)
    asyncio.run(exercise())


def test_failed_capture_retires_its_start_but_does_not_stop_borrowed_stream():
    async def exercise(borrowed):
        status = SimpleNamespace(IDLE="idle", STREAMING="streaming")
        namespace = dict(asyncio=asyncio, contextlib=contextlib, datetime=datetime,
            timedelta=timedelta, timezone=timezone,
            ffmpeg=SimpleNamespace(async_get_image=AsyncMock(return_value=b"invalid")),
            StreamStatus=status, STREAM_START_TIMEOUT_SECONDS=0.01, STREAM_TIMEOUT_SECONDS=0.01,
            FailedCommandException=RuntimeError, WebSocketConnectionException=ConnectionError,
            is_valid_snapshot=lambda _: False)
        capture = method("custom_components/eufy_security/camera.py", "async_refresh_stale_snapshot", namespace)
        product = SimpleNamespace(commands=["start_livestream", "stop_livestream"],
            image_last_updated=None, stream_status=status.STREAMING if borrowed else status.IDLE,
            start_livestream=AsyncMock(return_value=False), stop_livestream=AsyncMock(), properties={})
        class Camera:
            @property
            def is_streaming(self): return product.stream_status == status.STREAMING
        camera = Camera()
        camera.product, camera.hass = product, object()
        camera.coordinator = SimpleNamespace(stations={})
        camera._scheduled_snapshot_lock = asyncio.Lock()
        camera.stream_source = AsyncMock(return_value="test-source")
        assert not await capture(camera, force=True)
        assert product.stop_livestream.await_count == (0 if borrowed else 1)
        if borrowed: product.start_livestream.assert_not_awaited()
    asyncio.run(exercise(False))
    asyncio.run(exercise(True))


def test_stop_invalidates_pending_start_and_late_event_without_relay_restart():
    async def exercise():
        from collections import deque
        import logging
        status = SimpleNamespace(IDLE="idle", STREAMING="streaming", PREPARING="preparing")
        namespace = dict(asyncio=asyncio, StreamStatus=status,
            StreamProvider=SimpleNamespace(P2P="p2p"), Event=object,
            WebSocketConnectionException=ConnectionError, FailedCommandException=RuntimeError,
            _LOGGER=logging.getLogger("test"))
        path = "custom_components/eufy_security/eufy_security_api/camera.py"
        start = method(path, "start_livestream", namespace)
        stop = method(path, "stop_livestream", namespace)
        late = method(path, "_handle_livestream_started", namespace)
        initiated, release = asyncio.Event(), asyncio.Event()
        async def initiate(_):
            initiated.set()
            await release.wait()
            return True
        checker = asyncio.create_task(asyncio.sleep(60))
        camera = SimpleNamespace(_stream_start_lock=asyncio.Lock(),_stream_generation=0, stream_status=status.PREPARING,
            _initiate_start_stream=initiate, p2p_streamer=SimpleNamespace(retry=True, start=AsyncMock()),
            stream_checker=checker, stream_future=None, _p2p_start_attempt=None, video_queue=deque([b"old"]), audio_queue=deque(),
            api=SimpleNamespace(stop_livestream=AsyncMock()), product_type="camera", serial_no="test",
            p2p_started_event=asyncio.Event())
        pending = asyncio.create_task(start(camera))
        await initiated.wait()
        await stop(camera)
        release.set()
        assert not await pending
        await asyncio.sleep(0)
        assert checker.cancelled()
        assert camera.p2p_streamer.retry is False
        assert camera.stream_status == status.IDLE
        assert not camera.video_queue
        await late(camera, SimpleNamespace(data={}))
        assert not camera.p2p_started_event.is_set()
        assert camera.api.stop_livestream.await_count == 2
        camera.p2p_streamer.start.assert_not_awaited()
    asyncio.run(exercise())


def test_old_relay_generation_cannot_feed_a_new_stream():
    async def exercise():
        from collections import deque
        namespace = dict(asyncio=asyncio, STREAM_START_TIMEOUT_SECONDS=1, STREAM_TIMEOUT_SECONDS=1)
        chunk = method("custom_components/eufy_security/eufy_security_api/p2p_streamer.py", "chunk_generator", namespace)
        relay = SimpleNamespace(retry=None, camera=SimpleNamespace(_stream_generation=2))
        queue = deque([b"old-frame"])
        assert [part async for part in chunk(relay, queue, "video", 1)] == []
        assert list(queue) == [b"old-frame"]
        relay.retry = False
        assert [part async for part in chunk(relay, queue, "video", 2)] == []
    asyncio.run(exercise())


def test_relay_failure_retries_unless_user_stopped_during_request():
    async def exercise(stopped):
        import logging
        class Session:
            async def __aenter__(self): return self
            async def __aexit__(self, *_): pass
            async def post(self, *_args, **_kwargs):
                if stopped: relay.retry = False
                return SimpleNamespace(status=500)
        namespace = dict(asyncio=asyncio, _LOGGER=logging.getLogger("test"),
            GO2RTC_API_URL="http://{}:{}/api/stream", GO2RTC_API_PORT=1984,
            aiohttp=SimpleNamespace(ClientSession=Session, ClientTimeout=lambda **_: None))
        write = method("custom_components/eufy_security/eufy_security_api/p2p_streamer.py", "write_bytes", namespace)
        relay = SimpleNamespace(retry=None,
            camera=SimpleNamespace(_stream_generation=1, serial_no="test",
                config=SimpleNamespace(rtsp_server_address="local")),
            chunk_generator=lambda *_: None)
        await write(relay, [], "video", 1)
        assert relay.retry is (False if stopped else True)
    asyncio.run(exercise(False))
    asyncio.run(exercise(True))


def test_late_frames_do_not_accumulate_after_stop():
    async def exercise():
        from collections import deque
        status = SimpleNamespace(IDLE="idle", PREPARING="preparing")
        namespace = dict(StreamStatus=status, Event=object)
        receive = method("custom_components/eufy_security/eufy_security_api/camera.py",
            "_handle_livestream_video_data_received", namespace)
        camera = SimpleNamespace(stream_status=status.IDLE, video_queue=deque())
        event = SimpleNamespace(data={"buffer": {"data": [1, 2, 3]}})
        await receive(camera, event)
        assert not camera.video_queue
        camera.stream_status = status.PREPARING
        await receive(camera, event)
        assert list(camera.video_queue) == [bytearray([1, 2, 3])]
    asyncio.run(exercise())


def test_rejected_late_stop_keeps_queued_camera_and_station_events_flowing():
    async def exercise():
        from collections import OrderedDict
        from enum import Enum
        import logging
        namespace = dict(asyncio=asyncio, Enum=Enum, Event=object,
            _LOGGER=logging.getLogger("test"), StreamStatus=SimpleNamespace(IDLE="idle"))
        api_root = ROOT / "custom_components/eufy_security/eufy_security_api"
        for filename, names in [
            ("exceptions.py", {"BaseEufySecurityException", "FailedCommandException", "WebSocketConnectionException"}),
            ("const.py", {"EventNameToHandler"}),
        ]:
            tree = ast.parse((api_root / filename).read_text())
            nodes = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name in names]
            exec(compile(ast.Module(body=nodes, type_ignores=[]), filename, "exec"), namespace)
        late = method("custom_components/eufy_security/eufy_security_api/camera.py", "_handle_livestream_started", namespace)
        process = method("custom_components/eufy_security/eufy_security_api/product.py", "process_event", namespace)
        drain = method("custom_components/eufy_security/eufy_security_api/web_socket_client.py", "_process_events", namespace)
        updates, notifications = [], []
        finished = asyncio.Event()
        rejected = namespace["FailedCommandException"]("stop-test", "device_livestream_not_running")
        camera = SimpleNamespace(stream_status="idle", _stream_generation=1, _p2p_start_attempt=None,
            api=SimpleNamespace(stop_livestream=AsyncMock(side_effect=rejected)),
            product_type="camera", serial_no="test", p2p_started_event=asyncio.Event(),
            notify_state_update=lambda: notifications.append("camera"))
        camera._handle_livestream_started = MethodType(late, camera)
        async def changed(event):
            updates.append(event.data["target"])
            if len(updates) == 2: finished.set()
        camera._handle_property_changed = changed
        station = SimpleNamespace(_handle_property_changed=changed,
            notify_state_update=lambda: notifications.append("station"))
        async def callback(payload):
            product, event = payload
            await process(product, event)
        queue = OrderedDict(enumerate([
            (camera, SimpleNamespace(type="livestream started", data={})),
            (camera, SimpleNamespace(type="property changed", data={"target": "camera"})),
            (station, SimpleNamespace(type="property changed", data={"target": "station"})),
        ]))
        client = SimpleNamespace(_event_ready=asyncio.Event(), _pending_events=queue,
            message_callback=callback)
        client._event_ready.set()
        worker = asyncio.create_task(drain(client))
        try:
            await asyncio.wait_for(finished.wait(), 0.2)
            await asyncio.sleep(0)
            assert not worker.done()
            assert updates == ["camera", "station"]
            assert notifications == ["camera", "camera", "station"]
            assert not camera.p2p_started_event.is_set()
            assert camera.stream_status == "idle"
            camera.api.stop_livestream.assert_awaited_once()
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
    asyncio.run(exercise())


def test_failed_or_cancelled_commit_restores_all_fields_without_publishing():
    async def exercise(cancelled=False, newer_push=False):
        now=datetime.now(timezone.utc); old_time=now-timedelta(days=2)
        published=[]; scheduled=[]
        product=SimpleNamespace(properties={'picture':{'data':OLD}},image_last_updated=old_time,
            snapshot_source='disk_cache:push_event',notify_state_update=lambda:published.append('notify'))
        camera=SimpleNamespace(product=product,_last_image=OLD,
            async_update_token=lambda:published.append('token'),async_write_ha_state=lambda:published.append('state'))
        async def persist(_):
            assert published == []
            if newer_push:
                product.properties['picture']={'data':b'newer-push'}
                product.image_last_updated=now+timedelta(seconds=1)
                product.snapshot_source='push_event';camera._last_image=b'newer-push'
            if cancelled:raise asyncio.CancelledError()
            return False
        camera.coordinator=SimpleNamespace(async_persist_snapshot_capture=persist,
            _schedule_snapshot_cache_write=lambda:scheduled.append(True))
        commit=method('custom_components/eufy_security/camera.py','_commit_snapshot_capture',
                      dict(contextlib=contextlib,datetime=datetime))
        if cancelled:
            import pytest
            with pytest.raises(asyncio.CancelledError):await commit(camera,FRESH,now,'explicit_live_capture')
        else:assert not await commit(camera,FRESH,now,'explicit_live_capture')
        assert published == []
        if newer_push:
            assert camera._last_image == b'newer-push' and product.snapshot_source == 'push_event'
            assert product.image_last_updated == now+timedelta(seconds=1) and not scheduled
        else:
            assert camera._last_image == OLD and product.properties['picture']['data'] == OLD
            assert product.image_last_updated == old_time and product.snapshot_source == 'disk_cache:push_event'
            assert scheduled == [True]
    asyncio.run(exercise())
    asyncio.run(exercise(cancelled=True))
    asyncio.run(exercise(newer_push=True))


def test_direct_hevc_still_preserves_a_borrowed_stream_and_skips_ffmpeg_probe():
    async def exercise(borrowed):
        status = SimpleNamespace(IDLE='idle', STREAMING='streaming')
        ffmpeg = SimpleNamespace(async_get_image=AsyncMock(return_value=OLD))
        ns = dict(asyncio=asyncio, contextlib=contextlib, datetime=datetime,
            timedelta=timedelta, timezone=timezone, ffmpeg=ffmpeg, StreamStatus=status,
            STREAM_START_TIMEOUT_SECONDS=1, STREAM_TIMEOUT_SECONDS=1,
            FailedCommandException=RuntimeError, WebSocketConnectionException=ConnectionError,
            is_valid_snapshot=lambda image: image == FRESH)
        capture = method('custom_components/eufy_security/camera.py', 'async_refresh_stale_snapshot', ns)
        raw = SimpleNamespace(image=AsyncMock(return_value=FRESH))
        product = SimpleNamespace(commands=['start_livestream', 'stop_livestream'],
            image_last_updated=None, properties={}, stream_status=status.STREAMING if borrowed else status.IDLE,
            begin_snapshot_capture=lambda: raw, end_snapshot_capture=lambda value: ended.append(value),
            stop_livestream=AsyncMock())
        ended = []
        async def start():
            product.stream_status = status.STREAMING
            return True
        product.start_livestream = AsyncMock(side_effect=start)
        class Camera:
            @property
            def is_streaming(self): return product.stream_status == status.STREAMING
        camera = Camera()
        camera.product, camera.hass = product, object()
        camera.coordinator = SimpleNamespace(stations={})
        camera._scheduled_snapshot_lock = asyncio.Lock()
        camera._commit_snapshot_capture = AsyncMock(return_value=True)
        assert await capture(camera, force=True)
        ffmpeg.async_get_image.assert_not_awaited()
        assert ended == [raw]
        assert product.stop_livestream.await_count == (0 if borrowed else 1)
        assert product.start_livestream.await_count == (0 if borrowed else 1)
        args = camera._commit_snapshot_capture.await_args.args
        assert args[0] == FRESH and args[2] == 'explicit_live_capture:hevc_direct'
    asyncio.run(exercise(False))
    asyncio.run(exercise(True))


@pytest.mark.parametrize('source', ['explicit_live_capture:h264_direct', 'scheduled_live_capture:hevc_direct', 'disk_cache:explicit_live_capture:homebase_pro_rtc'])
def test_original_live_frame_is_not_recolored_for_camera_proxy_or_recognition(source):
    namespace = {'product_snapshot_bytes':lambda *_:FRESH}
    image = method('custom_components/eufy_security/camera.py', 'async_camera_image', namespace)
    camera = SimpleNamespace(product=SimpleNamespace(snapshot_source=source), _last_image=OLD,
        hass=SimpleNamespace(async_add_executor_job=AsyncMock(side_effect=AssertionError('must preserve original pixels'))))
    assert asyncio.run(image(camera)) == FRESH
    camera.hass.async_add_executor_job.assert_not_awaited()


def test_scheduled_capture_waits_for_user_start_and_never_stops_it():
    async def exercise():
        status=SimpleNamespace(IDLE='idle',PREPARING='preparing',STREAMING='streaming')
        namespace=dict(asyncio=asyncio,contextlib=contextlib,datetime=datetime,timedelta=timedelta,timezone=timezone,
            StreamStatus=status,ServiceValidationError=RuntimeError)
        capture=method('custom_components/eufy_security/camera.py','async_refresh_stale_snapshot',namespace)
        start=method('custom_components/eufy_security/camera.py','_start_livestream',namespace)
        entered,release=asyncio.Event(),asyncio.Event()
        product=SimpleNamespace(image_last_updated=None,properties={},commands=['start_livestream','stop_livestream'],
            stream_status=status.IDLE,stop_livestream=AsyncMock())
        async def user_start():
            product.stream_status=status.PREPARING;entered.set();await release.wait()
            product.stream_status=status.STREAMING;return True
        product.start_livestream=user_start
        class Camera:
            @property
            def is_streaming(self):return product.stream_status==status.STREAMING
        camera=Camera();camera.product=product;camera.coordinator=SimpleNamespace(stations={},_snapshot_session_lock=asyncio.Lock())
        camera._scheduled_snapshot_lock=asyncio.Lock();camera._cancel_pending_stream_stop=lambda:None
        camera.async_write_ha_state=lambda:None
        user=asyncio.create_task(start(camera));await entered.wait()
        scheduled=asyncio.create_task(capture(camera,force=False));await asyncio.sleep(0)
        assert not scheduled.done()
        release.set();await user
        assert await scheduled is False
        assert product.stream_status==status.STREAMING
        product.stop_livestream.assert_not_awaited()
    asyncio.run(exercise())


def test_user_start_waits_until_capture_owned_cleanup_finishes():
    async def exercise():
        status=SimpleNamespace(IDLE='idle',STREAMING='streaming')
        namespace=dict(asyncio=asyncio,contextlib=contextlib,datetime=datetime,timedelta=timedelta,timezone=timezone,
            StreamStatus=status,ServiceValidationError=RuntimeError,STREAM_START_TIMEOUT_SECONDS=1,STREAM_TIMEOUT_SECONDS=1,
            FailedCommandException=RuntimeError,WebSocketConnectionException=ConnectionError,is_valid_snapshot=lambda b:b==FRESH,
            ffmpeg=SimpleNamespace(async_get_image=AsyncMock(return_value=FRESH)))
        capture=method('custom_components/eufy_security/camera.py','async_refresh_stale_snapshot',namespace)
        start=method('custom_components/eufy_security/camera.py','_start_livestream',namespace)
        entered,release=asyncio.Event(),asyncio.Event();order=[]
        product=SimpleNamespace(image_last_updated=None,properties={},commands=['start_livestream','stop_livestream'],stream_status=status.IDLE)
        async def begin():
            order.append('start')
            if len(order)==1:entered.set();await release.wait()
            product.stream_status=status.STREAMING;return True
        async def stop():order.append('capture cleanup');product.stream_status=status.IDLE
        product.start_livestream=begin;product.stop_livestream=stop
        class Camera:
            @property
            def is_streaming(self):return product.stream_status==status.STREAMING
        camera=Camera();camera.product=product;camera.coordinator=SimpleNamespace(stations={},_snapshot_session_lock=asyncio.Lock())
        camera._scheduled_snapshot_lock=asyncio.Lock();camera._cancel_pending_stream_stop=lambda:None
        camera.async_write_ha_state=lambda:None;camera._commit_snapshot_capture=AsyncMock(return_value=True)
        camera.hass=object();camera.stream_source=AsyncMock(return_value='test')
        scheduled=asyncio.create_task(capture(camera,force=False));await entered.wait()
        user=asyncio.create_task(start(camera));await asyncio.sleep(0)
        assert order==['start'] and not user.done()
        release.set();assert await scheduled
        await user;assert order==['start','capture cleanup','start']
        assert product.stream_status==status.STREAMING
    asyncio.run(exercise())


@pytest.mark.parametrize('rtsp', [False,True])
@pytest.mark.parametrize('failure', [False,TimeoutError])
def test_failed_user_start_is_retired_instead_of_blocking_all_background_work(rtsp, failure):
    import logging
    async def exercise():
        status=SimpleNamespace(IDLE='idle',PREPARING='preparing')
        ns=dict(asyncio=asyncio,contextlib=contextlib,StreamStatus=status,
                ServiceValidationError=RuntimeError,_LOGGER=logging.getLogger('test'))
        start=method('custom_components/eufy_security/camera.py','_start_rtsp_livestream' if rtsp else '_start_livestream',ns)
        cleanup=method('custom_components/eufy_security/camera.py','_retire_failed_stream_start',ns)
        async def failed():
            product.stream_status=status.PREPARING
            if failure:raise failure()
            return False
        product=SimpleNamespace(model='synthetic',stream_status=status.IDLE,start_livestream=failed,start_rtsp_livestream=failed,
            stop_livestream=AsyncMock(),stop_rtsp_livestream=AsyncMock())
        camera=SimpleNamespace(product=product,is_streaming=False,_scheduled_snapshot_lock=asyncio.Lock(),
            coordinator=SimpleNamespace(_snapshot_session_lock=asyncio.Lock()),_cancel_pending_stream_stop=lambda:None,
            _stop_hass_streaming=AsyncMock(),async_write_ha_state=lambda:None)
        camera._retire_failed_stream_start=MethodType(cleanup,camera)
        with pytest.raises((RuntimeError,TimeoutError)):await start(camera)
        assert product.stream_status==status.IDLE
        (product.stop_rtsp_livestream if rtsp else product.stop_livestream).assert_awaited_once()
        assert not camera._scheduled_snapshot_lock.locked() and not camera.coordinator._snapshot_session_lock.locked()
    asyncio.run(exercise())


def test_redundant_rtsp_start_keeps_the_existing_user_stream_intact():
    async def exercise():
        ns={'StreamProvider':SimpleNamespace(RTSP='rtsp')}
        start=method('custom_components/eufy_security/camera.py','_start_rtsp_livestream',ns)
        product=SimpleNamespace(stream_provider='rtsp',start_rtsp_livestream=AsyncMock(),stop_rtsp_livestream=AsyncMock())
        camera=SimpleNamespace(product=product,is_streaming=True,coordinator=SimpleNamespace(_snapshot_session_lock=asyncio.Lock()),
            _scheduled_snapshot_lock=asyncio.Lock(),async_write_ha_state=lambda:None,_retire_failed_stream_start=AsyncMock())
        await start(camera)
        product.start_rtsp_livestream.assert_not_awaited()
        product.stop_rtsp_livestream.assert_not_awaited()
        camera._retire_failed_stream_start.assert_not_awaited()
    asyncio.run(exercise())


@pytest.mark.parametrize('failure', [False,ConnectionError])
def test_api_level_failed_start_clears_preparing_for_automatic_retry_callers(failure):
    import logging
    from collections import deque
    async def exercise():
        status=SimpleNamespace(IDLE='idle',PREPARING='preparing',STREAMING='streaming')
        ns=dict(asyncio=asyncio,StreamStatus=status,StreamProvider=SimpleNamespace(P2P='p2p'),
            FailedCommandException=RuntimeError,WebSocketConnectionException=ConnectionError,_LOGGER=logging.getLogger('test'))
        path='custom_components/eufy_security/eufy_security_api/camera.py'
        start=method(path,'start_livestream',ns)
        retire=method(path,'_retire_failed_p2p_start',ns)
        stop=method(path,'stop_livestream',ns)
        async def initiate(_):
            camera.stream_status=status.PREPARING
            if failure:raise failure()
            return False
        camera=SimpleNamespace(_stream_start_lock=asyncio.Lock(),_stream_generation=0,stream_status=status.IDLE,_initiate_start_stream=initiate,
            p2p_streamer=SimpleNamespace(retry=True),stream_future=None,stream_checker=None,
            api=SimpleNamespace(stop_livestream=AsyncMock()),product_type='camera',serial_no='synthetic',
            video_queue=deque(),audio_queue=deque(),_p2p_start_attempt=None)
        camera._retire_failed_p2p_start=MethodType(retire,camera)
        camera.stop_livestream=MethodType(stop,camera)
        if failure:
            with pytest.raises(failure):await start(camera)
        else:assert await start(camera) is False
        assert camera.stream_status==status.IDLE and camera._stream_generation==1
        assert camera.p2p_streamer.retry is False
        camera.api.stop_livestream.assert_awaited_once()
    asyncio.run(exercise())


@pytest.mark.parametrize('new_rtsp', [False,True])
@pytest.mark.parametrize('failed_rtsp', [False,True])
def test_api_retry_retirement_cannot_race_a_new_user_start(new_rtsp, failed_rtsp):
    import logging
    from collections import deque
    async def exercise():
        status=SimpleNamespace(IDLE='idle',PREPARING='preparing',STREAMING='streaming')
        ns=dict(asyncio=asyncio,StreamStatus=status,StreamProvider=SimpleNamespace(P2P='p2p',RTSP='rtsp'),
            FailedCommandException=RuntimeError,WebSocketConnectionException=ConnectionError,_LOGGER=logging.getLogger('test'))
        path='custom_components/eufy_security/eufy_security_api/camera.py'
        start=method(path,'start_livestream',ns);rtsp=method(path,'start_rtsp_livestream',ns)
        retire=method(path,'_retire_failed_p2p_start',ns);stop=method(path,'stop_livestream',ns)
        stopping,release=asyncio.Event(),asyncio.Event();count=[]
        async def initiate(provider):
            count.append(provider);camera.stream_status=status.PREPARING
            return len(count)>1
        async def stop_remote(*_):stopping.set();await release.wait()
        camera=SimpleNamespace(_stream_start_lock=asyncio.Lock(),_stream_generation=0,stream_status=status.IDLE,
            _initiate_start_stream=initiate,p2p_streamer=SimpleNamespace(retry=True,start=AsyncMock()),
            stream_future=None,stream_checker=None,_check_live_stream=AsyncMock(),
            api=SimpleNamespace(stop_livestream=stop_remote,stop_rtsp_livestream=stop_remote),product_type='camera',serial_no='synthetic',
            video_queue=deque(),audio_queue=deque(),_p2p_start_attempt=None)
        camera._retire_failed_p2p_start=MethodType(retire,camera);camera.stop_livestream=MethodType(stop,camera)
        camera._retire_failed_rtsp_start=MethodType(method(path,'_retire_failed_rtsp_start',ns),camera)
        camera.stop_rtsp_livestream=MethodType(method(path,'stop_rtsp_livestream',ns),camera)
        automatic=asyncio.create_task((rtsp if failed_rtsp else start)(camera));await stopping.wait()
        user=asyncio.create_task((rtsp if new_rtsp else start)(camera));await asyncio.sleep(0)
        assert len(count)==1 and not user.done()
        release.set();assert await automatic is False
        assert await user is True
        assert camera.stream_status==status.STREAMING
        for task in (camera.stream_future,camera.stream_checker):
            if task:await task
    asyncio.run(exercise())


def test_automatic_retry_waits_for_inventory_capture_admission():
    import logging
    async def exercise():
        status=SimpleNamespace(IDLE='idle')
        ns=dict(asyncio=asyncio,StreamStatus=status,WebSocketConnectionException=ConnectionError,
            FailedCommandException=RuntimeError,_LOGGER=logging.getLogger('test'))
        check=method('custom_components/eufy_security/eufy_security_api/camera.py','_check_live_stream',ns)
        lock=asyncio.Lock()
        camera=SimpleNamespace(_stream_retry_admission_lock=lock,p2p_streamer=SimpleNamespace(retry=True),
            stream_status=status.IDLE,start_livestream=AsyncMock(return_value=True))
        async with lock:
            retry=asyncio.create_task(check(camera));await asyncio.sleep(0)
            camera.start_livestream.assert_not_awaited();assert not retry.done()
        await retry;camera.start_livestream.assert_awaited_once()
    asyncio.run(exercise())


@pytest.mark.parametrize('window', [0.35,2])
@pytest.mark.parametrize('relay_wins', [False,True])
def test_late_native_frame_remains_eligible_during_relay_probe(window, relay_wins):
    async def exercise():
        status=SimpleNamespace(IDLE='idle',STREAMING='streaming')
        release=asyncio.Event();ended=[];cancelled=[]
        async def native_image(timeout):
            try:
                await release.wait();return FRESH
            except asyncio.CancelledError:
                cancelled.append(True);raise
        async def relay_probe(*_):
            if relay_wins:return FRESH
            release.set();return None
        raw=SimpleNamespace(image=native_image,codec='h264')
        product=SimpleNamespace(commands=['start_livestream','stop_livestream'],image_last_updated=None,
            properties={},stream_status=status.STREAMING,begin_snapshot_capture=lambda:raw,
            end_snapshot_capture=lambda value:ended.append(value),stop_livestream=AsyncMock())
        class Camera:
            @property
            def is_streaming(self):return product.stream_status==status.STREAMING
        camera=Camera();camera.product=product;camera.hass=object();camera.coordinator=SimpleNamespace(stations={})
        camera._scheduled_snapshot_lock=asyncio.Lock();camera.stream_source=AsyncMock(return_value='test')
        camera._commit_snapshot_capture=AsyncMock(return_value=True)
        ns=dict(asyncio=asyncio,contextlib=contextlib,datetime=datetime,timedelta=timedelta,timezone=timezone,
            StreamStatus=status,STREAM_START_TIMEOUT_SECONDS=1,STREAM_TIMEOUT_SECONDS=window,
            FailedCommandException=RuntimeError,WebSocketConnectionException=ConnectionError,
            is_valid_snapshot=lambda b:b==FRESH,ffmpeg=SimpleNamespace(async_get_image=relay_probe))
        capture=method('custom_components/eufy_security/camera.py','async_refresh_stale_snapshot',ns)
        assert await capture(camera,force=True)
        assert camera._commit_snapshot_capture.await_args.args[0]==FRESH
        assert camera._commit_snapshot_capture.await_args.args[2]==('explicit_live_capture' if relay_wins else 'explicit_live_capture:h264_direct')
        assert cancelled==([True] if relay_wins else [])
        assert ended==[raw];product.stop_livestream.assert_not_awaited()
    asyncio.run(exercise())


def make_live_admission_fixture(*, model="T817L", station_model="T9000", limit=0.02):
    status = SimpleNamespace(IDLE="idle", PREPARING="preparing", STREAMING="streaming")
    ns = dict(
        asyncio=asyncio, Callable=Callable, StreamStatus=status, contextlib=contextlib, _LOGGER=Mock(),
        StreamProvider=SimpleNamespace(P2P="p2p", RTSP="rtsp"),
        ServiceValidationError=ValueError, _C31_LIVE_ADMISSION_SECONDS=limit,
    )
    start_entity = method("custom_components/eufy_security/camera.py", "_start_livestream", ns)
    start_rtsp = method("custom_components/eufy_security/camera.py", "_start_rtsp_livestream", ns)
    start_product = method("custom_components/eufy_security/eufy_security_api/camera.py", "start_livestream", ns)
    product = SimpleNamespace(
        model=model, properties={"stationSerialNumber": "hub"}, stream_status=status.IDLE,
        _stream_start_lock=asyncio.Lock(), _stream_generation=0,
        _initiate_start_stream=AsyncMock(return_value=True), api=SimpleNamespace(queued_c31_livestream=False),
        _retire_failed_p2p_start=AsyncMock(), p2p_streamer=SimpleNamespace(start=AsyncMock()),
        _check_live_stream=AsyncMock(), start_rtsp_livestream=AsyncMock(return_value=True),
    )
    product.start_livestream = MethodType(start_product, product)
    camera = SimpleNamespace(
        product=product, is_streaming=False, _scheduled_snapshot_lock=asyncio.Lock(),
        coordinator=SimpleNamespace(
            _snapshot_session_lock=asyncio.Lock(), stations={"hub": SimpleNamespace(model=station_model)},
        ),
        _cancel_pending_stream_stop=Mock(), _retire_failed_stream_start=AsyncMock(),
        async_write_ha_state=lambda: None,
    )
    return camera, start_entity, start_rtsp


@pytest.mark.parametrize("held", ["inventory", "camera", "product"])
def test_c31_busy_expiration_never_starts_or_retires_stream_after_lock_release(held):
    async def exercise():
        camera, start, _ = make_live_admission_fixture()
        locks = {
            "inventory": camera.coordinator._snapshot_session_lock,
            "camera": camera._scheduled_snapshot_lock,
            "product": camera.product._stream_start_lock,
        }
        async with locks[held]:
            with pytest.raises(ValueError, match="Camera is busy"):
                await start(camera)
            assert all(lock.locked() == (name == held) for name, lock in locks.items())
        await asyncio.sleep(0)
        camera.product._initiate_start_stream.assert_not_awaited()
        camera.product._retire_failed_p2p_start.assert_not_awaited()
        camera._retire_failed_stream_start.assert_not_awaited()
        camera._cancel_pending_stream_stop.assert_not_called()
        assert camera.product.stream_status == "idle"
    asyncio.run(exercise())


@pytest.mark.parametrize("background_station", ["different-hub", "hub", None])
def test_owned_c31_preview_only_bypasses_another_hubs_scheduled_capture(background_station):
    async def exercise():
        camera, start, _ = make_live_admission_fixture()
        attempt = "a" * 32
        camera._owned_preview = object()
        camera._current_owned_preview = lambda: (("owner", attempt), None)
        camera.coordinator._scheduled_snapshot_station = background_station
        async def product_start(*, on_admitted, attempt_id):
            on_admitted()
            assert attempt_id == attempt
            return True
        camera.product.start_livestream = AsyncMock(side_effect=product_start)
        async with camera.coordinator._snapshot_session_lock:
            if background_station == "different-hub":
                await start(camera, attempt_id=attempt)
                camera.product.start_livestream.assert_awaited_once()
            else:
                with pytest.raises(ValueError, match="Camera is busy"):
                    await start(camera, attempt_id=attempt)
                camera.product.start_livestream.assert_not_awaited()
            assert camera.coordinator._snapshot_session_lock.locked()
        camera._retire_failed_stream_start.assert_not_awaited()
    asyncio.run(exercise())


def test_owned_c31_preview_rechecks_scheduled_station_before_dispatch():
    async def exercise():
        camera, start, _ = make_live_admission_fixture(limit=1)
        attempt = "a" * 32
        camera._owned_preview = object()
        camera._current_owned_preview = lambda: (("owner", attempt), None)
        camera.coordinator._scheduled_snapshot_station = "different-hub"
        dispatch = Mock()

        async def product_start(*, on_admitted, attempt_id):
            camera.coordinator._scheduled_snapshot_station = "hub"
            on_admitted()
            dispatch(attempt_id)
            return True

        camera.product.start_livestream = product_start
        async with camera.coordinator._snapshot_session_lock:
            with pytest.raises(ValueError, match="Camera is busy"):
                await start(camera, attempt_id=attempt)
            assert camera.coordinator._snapshot_session_lock.locked()
        dispatch.assert_not_called()
        camera._retire_failed_stream_start.assert_not_awaited()
    asyncio.run(exercise())


def test_c31_caller_cancellation_during_product_admission_releases_only_its_locks():
    async def exercise():
        camera, start, _ = make_live_admission_fixture(limit=1)
        async with camera.product._stream_start_lock:
            task = asyncio.create_task(start(camera))
            await asyncio.sleep(0)
            assert camera._scheduled_snapshot_lock.locked()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not camera.coordinator._snapshot_session_lock.locked()
            assert not camera._scheduled_snapshot_lock.locked()
            assert camera.product._stream_start_lock.locked()
        camera._cancel_pending_stream_stop.assert_not_called()
        camera.product._initiate_start_stream.assert_not_awaited()
        camera._retire_failed_stream_start.assert_not_awaited()
    asyncio.run(exercise())


@pytest.mark.parametrize("fails", [False, True])
def test_c31_media_start_keeps_its_normal_budget_after_admission(fails):
    async def exercise():
        camera, start, _ = make_live_admission_fixture(limit=0.02)
        async def start_media(_provider):
            await asyncio.sleep(0.04)
            return not fails
        camera.product._initiate_start_stream.side_effect = start_media
        if fails:
            with pytest.raises(ValueError, match="delivered no media"):
                await start(camera)
            camera._retire_failed_stream_start.assert_awaited_once()
        else:
            await start(camera)
            await asyncio.gather(camera.product.stream_future, camera.product.stream_checker)
            assert camera.product.stream_status == "streaming"
            camera._retire_failed_stream_start.assert_not_awaited()
        camera._cancel_pending_stream_stop.assert_called_once()
    asyncio.run(exercise())


@pytest.mark.parametrize(("model", "station", "rtsp"), [
    ("T817L", "T8030", False), ("T8171", "T9000", False), ("T817L", "T9000", True),
])
def test_c31_admission_deadline_does_not_change_other_p2p_or_rtsp(model, station, rtsp):
    async def exercise():
        camera, start, start_rtsp = make_live_admission_fixture(model=model, station_model=station)
        async with camera.coordinator._snapshot_session_lock:
            task = asyncio.create_task((start_rtsp if rtsp else start)(camera))
            await asyncio.sleep(0.04)
            assert not task.done()
        await task
        if rtsp:
            camera.product.start_rtsp_livestream.assert_awaited_once()
        else:
            await asyncio.gather(camera.product.stream_future, camera.product.stream_checker)
            camera.product._initiate_start_stream.assert_awaited_once()
        camera._retire_failed_stream_start.assert_not_awaited()
    asyncio.run(exercise())


@pytest.mark.parametrize("producer_state", ["video", "dummy", "retired"])
def test_c31_relay_waits_for_current_registered_video_producer(producer_state):
    async def exercise():
        configured = asyncio.Event()
        relay_task = Mock()
        relay_task.done.return_value = False
        camera = SimpleNamespace(
            config=SimpleNamespace(rtsp_server_address="go2rtc"),
            serial_no="synthetic",
            _stream_generation=5,
            stream_future=relay_task,
            is_streaming=True,
        )

        async def inventory():
            if producer_state == "retired":
                camera.stream_future = Mock()  # New relay, even at the same generation.
            if producer_state == "dummy":
                return {"producers": [{"url": "tcp://127.0.0.1:65535"}]}
            return {"producers": [{"format_name": "hevc", "medias": ["video, recvonly, H265"]}]}

        response = SimpleNamespace(status=200, json=inventory)
        request = Mock(return_value=contextlib.nullcontext(response))
        client = Mock(return_value=contextlib.nullcontext(SimpleNamespace(get=request)))
        wait = method(
            "custom_components/eufy_security/eufy_security_api/p2p_streamer.py",
            "wait_for_video",
            dict(
                asyncio=asyncio, GO2RTC_API_URL="http://{0}:{1}/api/stream", GO2RTC_API_PORT=1984,
                aiohttp=SimpleNamespace(ClientSession=client, ClientTimeout=Mock(), ClientError=RuntimeError),
            ),
        )
        waiting = asyncio.create_task(
            wait(SimpleNamespace(camera=camera), 5, configured, relay_task, timeout=0.35)
        )
        await asyncio.sleep(0)
        request.assert_not_called()
        configured.set()
        assert await waiting is (producer_state == "video")
        assert request.call_args.kwargs["params"] == {"src": "synthetic"}

    asyncio.run(exercise())


@pytest.mark.parametrize("replaced", [False, True])
def test_c31_relay_failure_releases_only_its_source_without_automatic_reopen(replaced):
    import logging

    async def exercise():
        status = SimpleNamespace(IDLE="idle", STREAMING="streaming")
        check = method(
            "custom_components/eufy_security/eufy_security_api/camera.py", "_check_live_stream",
            dict(
                asyncio=asyncio, StreamStatus=status, WebSocketConnectionException=ConnectionError,
                FailedCommandException=RuntimeError, _LOGGER=logging.getLogger("test"),
            ),
        )
        camera = SimpleNamespace(
            _stream_retry_admission_lock=asyncio.Lock(),
            p2p_streamer=SimpleNamespace(retry=True), stream_status=status.STREAMING,
            start_livestream=AsyncMock(), stop_livestream=AsyncMock(),
            stream_checker=Mock() if replaced else asyncio.current_task(),
        )
        await check(camera, restart_on_relay_error=False)
        if replaced:
            camera.stop_livestream.assert_not_awaited()
        else:
            camera.stop_livestream.assert_awaited_once_with(is_internal=True)
        camera.start_livestream.assert_not_awaited()

    asyncio.run(exercise())


def test_mjpeg_waits_for_relay_before_opening_ffmpeg():
    async def exercise():
        release = asyncio.Event()
        entered = asyncio.Event()

        async def wait_for_relay():
            entered.set()
            await release.wait()
            return False

        ffmpeg = Mock()
        proxy = AsyncMock()
        handle = method(
            "custom_components/eufy_security/camera.py", "handle_async_mjpeg_stream",
            dict(
                asyncio=asyncio, CameraMjpeg=ffmpeg, STREAM_TIMEOUT_SECONDS=15,
                async_aiohttp_proxy_stream=proxy, ServiceValidationError=ValueError,
                StreamProvider=SimpleNamespace(P2P="p2p"),
            ),
        )
        camera = SimpleNamespace(
            stream_source=AsyncMock(return_value="existing-source"), _active_proxy_viewers=0,
            product=SimpleNamespace(
                stream_provider="p2p", wait_for_live_relay=wait_for_relay, stream_future=Mock(),
            ),
            is_streaming=True, _schedule_p2p_stream_stop=Mock(),
        )
        preview = asyncio.create_task(handle(camera, object()))
        await entered.wait()
        ffmpeg.assert_not_called()
        release.set()
        with pytest.raises(ValueError, match="relay did not become ready"):
            await preview
        ffmpeg.assert_not_called()
        proxy.assert_not_awaited()
        assert camera._active_proxy_viewers == 0
        camera._schedule_p2p_stream_stop.assert_called_once()

    asyncio.run(exercise())


@pytest.mark.parametrize("outcome", ["media", "failure", "timeout", "stop"])
def test_owned_queued_c31_media_deadline_and_attempt_correlation(outcome):
    from collections import deque
    from logging import getLogger
    from uuid import UUID

    async def exercise():
        path = "custom_components/eufy_security/eufy_security_api/camera.py"
        status = SimpleNamespace(IDLE="idle", PREPARING="preparing", STREAMING="streaming")
        identifier = UUID(hex="a" * 32)
        ns = dict(
            asyncio=asyncio, Event=object, StreamStatus=status, StreamProvider=SimpleNamespace(P2P="p2p"),
            uuid4=lambda: identifier, QUEUED_C31_START_TIMEOUT_SECONDS=0.06, _LOGGER=getLogger("test"),
        )
        start = method(path, "_initiate_queued_c31_start", ns)
        started = method(path, "_handle_livestream_started", ns)
        failed = method(path, "_handle_livestream_start_failed", ns)
        stop = method(path, "stop_livestream", ns)
        acked = asyncio.Event()

        async def accept(*args, **kwargs):
            assert kwargs == {"start_attempt": identifier.hex}
            acked.set()

        remote_stop = AsyncMock()
        camera = SimpleNamespace(
            set_stream_provider=Mock(), p2p_started_event=asyncio.Event(), product_type="camera",
            api=SimpleNamespace(start_livestream=accept, stop_livestream=remote_stop),
            serial_no="fixture", stream_status=status.IDLE, stream_future=None, stream_checker=None,
            _p2p_start_attempt=None, _stream_generation=0, p2p_streamer=SimpleNamespace(retry=None),
            video_queue=deque(), audio_queue=deque(),
        )
        task = asyncio.create_task(start(camera))
        await acked.wait()
        assert camera.stream_status == status.PREPARING
        assert not task.done()

        unrelated = SimpleNamespace(data={"startAttempt": "b" * 32, "reason": "station_busy"})
        await started(camera, unrelated)
        await failed(camera, unrelated)
        assert not camera.p2p_started_event.is_set()

        event = SimpleNamespace(data={"startAttempt": identifier.hex, "reason": "station_busy"})
        if outcome == "media":
            await started(camera, event)
        elif outcome == "failure":
            await failed(camera, event)
        elif outcome == "stop":
            await stop(camera)
            await started(camera, event)  # Delayed packet must not resurrect the source.
        assert await task is (outcome == "media")
        if outcome == "stop":
            assert camera.stream_status == status.IDLE
            remote_stop.assert_awaited_once_with("camera", "fixture", start_attempt=identifier.hex)

    asyncio.run(exercise())


def test_queue_capability_is_used_only_for_an_explicit_c31_live_start():
    async def exercise():
        camera, start, _ = make_live_admission_fixture()
        camera.product.api.queued_c31_livestream = True
        camera.product._initiate_queued_c31_start = AsyncMock(return_value=True)
        await start(camera)
        camera.product._initiate_queued_c31_start.assert_awaited_once()
        camera.product._initiate_start_stream.assert_not_awaited()

        automatic, _, _ = make_live_admission_fixture()
        automatic.product.api.queued_c31_livestream = True
        automatic.product._initiate_queued_c31_start = AsyncMock(return_value=True)
        assert await automatic.product.start_livestream()
        automatic.product._initiate_start_stream.assert_awaited_once()
        automatic.product._initiate_queued_c31_start.assert_not_awaited()

    asyncio.run(exercise())

def make_owned_preview_fixture():
    from collections import deque
    import logging

    status = SimpleNamespace(IDLE="idle", PREPARING="preparing", STREAMING="streaming")
    ns = dict(asyncio=asyncio, StreamStatus=status, ServiceValidationError=ValueError, _LOGGER=logging.getLogger("test"),
              _OWNED_PREVIEW_CANCEL_WINDOW_SECONDS=90)
    camera = SimpleNamespace(
        product=SimpleNamespace(model="T817L", properties={"stationSerialNumber": "hub"},
            stream_status=status.IDLE, api=SimpleNamespace(queued_c31_livestream=True),
            _p2p_start_attempt=None, stop_livestream=AsyncMock()),
        coordinator=SimpleNamespace(stations={"hub": SimpleNamespace(model="T9000")}),
        _owned_preview=None, _owned_preview_stopping=None, _cancelled_previews=deque(maxlen=64),
        _active_proxy_viewers=0, _start_livestream=AsyncMock(),
        _cancel_pending_stream_stop=Mock(), _stop_hass_streaming=AsyncMock(),
        async_write_ha_state=Mock(),
    )
    for name in ("_is_c31_on_pro", "_is_direct_live_on_pro", "_is_owned_east_360", "_supports_owned_preview",
                 "_current_owned_preview", "_start_owned_preview", "_stop_owned_preview"):
        node = next(node for node in ast.walk(ast.parse((ROOT / "custom_components/eufy_security/camera.py").read_text()))
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name)
        exec(compile(ast.Module(body=[node], type_ignores=[]), "camera.py", "exec"), ns)
        setattr(camera, name, MethodType(ns[name], camera))
    return camera


def test_owned_preview_stop_before_start_cancels_only_matching_admin_attempt():
    async def exercise():
        camera = make_owned_preview_fixture()
        attempt = "a" * 32
        await camera._stop_owned_preview("admin-one", attempt)
        with pytest.raises(ValueError, match="cancelled"):
            await camera._start_owned_preview("admin-one", attempt)
        camera._start_livestream.assert_not_awaited()
        await camera._start_owned_preview("admin-two", attempt)
        camera._start_livestream.assert_awaited_once_with(attempt_id=attempt)

    asyncio.run(exercise())


def test_owned_preview_wrong_owner_and_duplicate_stop_do_not_interrupt_cleanup():
    async def exercise():
        camera = make_owned_preview_fixture()
        pending, cleanup_started, cleanup_done = asyncio.Event(), asyncio.Event(), asyncio.Event()
        cancellations = []

        async def wait_for_index(*, attempt_id):
            assert attempt_id == "b" * 32
            pending.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                cancellations.append(attempt_id)
                cleanup_started.set()
                await cleanup_done.wait()
                raise

        camera._start_livestream.side_effect = wait_for_index
        start = asyncio.create_task(camera._start_owned_preview("owner", "b" * 32))
        await pending.wait()
        await camera._stop_owned_preview("wrong-owner", "b" * 32)
        assert not start.done()
        stop = asyncio.create_task(camera._stop_owned_preview("owner", "b" * 32))
        await cleanup_started.wait()
        await camera._stop_owned_preview("owner", "b" * 32)
        assert not start.done()
        cleanup_done.set()
        await stop
        assert start.cancelled() and cancellations == ["b" * 32]
        camera.product.stop_livestream.assert_not_awaited()

    asyncio.run(exercise())


def test_owned_preview_stop_never_retires_a_different_active_attempt():
    async def exercise():
        camera = make_owned_preview_fixture()

        async def media(*, attempt_id):
            camera.product.stream_status = "streaming"
            camera.product._p2p_start_attempt = attempt_id

        camera._start_livestream.side_effect = media
        await asyncio.create_task(camera._start_owned_preview("owner", "a" * 32))
        await camera._stop_owned_preview("owner", "b" * 32)
        camera.product.stop_livestream.assert_not_awaited()
        await camera._stop_owned_preview("owner", "a" * 32)
        await camera._stop_owned_preview("owner", "a" * 32)
        camera.product.stop_livestream.assert_awaited_once()

    asyncio.run(exercise())


@pytest.mark.parametrize("mode", ["owner", "wrong_owner", "non_admin", "busy", "no_boundary", "disconnect"])
def test_owned_preview_sse_repackages_only_the_current_admin_stream(mode):
    import base64
    import re
    from contextlib import asynccontextmanager, suppress

    class HTTPError(Exception):
        def __init__(self, *, text=None):
            super().__init__(text)

    errors_by_name = {
        name: type(name, (HTTPError,), {})
        for name in ("HTTPForbidden", "HTTPBadRequest", "HTTPNotFound", "HTTPConflict",
                     "HTTPBadGateway", "HTTPGatewayTimeout")
    }

    async def exercise():
        class Camera:
            pass

        camera = Camera()
        owner = ("owner", "a" * 32)
        source = SimpleNamespace(closed=False)
        camera._current_owned_preview = lambda: (owner, None)
        camera.is_streaming = True
        camera._active_proxy_viewers = int(mode == "busy")
        camera._stop_owned_preview = AsyncMock()
        camera.ffmpeg = SimpleNamespace(binary="fixture-ffmpeg")
        camera.product = SimpleNamespace(owned_preview_input=Mock(return_value=source))
        boundary = "fixture_boundary"
        delimiter = f"--{boundary}\r\n".encode()
        jpeg = b"\xff\xd8\xfffixture-jpeg\xff\xd9"
        activity = []
        reader = SimpleNamespace(
            readexactly=AsyncMock(return_value=b"invalid" if mode == "no_boundary" else delimiter),
            read=AsyncMock(side_effect=[jpeg, b""]),
        )

        @asynccontextmanager
        async def open_mjpeg(binary, accepted_source):
            assert binary == camera.ffmpeg.binary and accepted_source is source
            activity.append("open")
            try:
                yield reader
            finally:
                activity.append("close")

        class Response:
            prepared = False

            def __init__(self, *, headers):
                self.headers = headers
                self.parts = []

            async def prepare(self, _):
                self.prepared = True

            async def write(self, data):
                if mode == "disconnect":
                    raise ConnectionResetError()
                self.parts.append(data)

        fake_web = SimpleNamespace(StreamResponse=Response, Request=object, **errors_by_name)
        path = ROOT / "custom_components/eufy_security/http.py"
        definition = next(node for node in ast.parse(path.read_text()).body
                          if isinstance(node, ast.ClassDef) and node.name == "OwnedPreviewView")
        get = next(node for node in definition.body if isinstance(node, ast.AsyncFunctionDef))
        get.body = [node for node in get.body if not isinstance(node, ast.ImportFrom)]
        ns = dict(asyncio=asyncio, base64=base64, re=re, web=fake_web, suppress=suppress,
                  FailedCommandException=RuntimeError, WebSocketConnectionException=ConnectionError,
                  BOUNDARY=boundary, OUTPUT_CHUNK_BYTES=16384, open_owned_mjpeg=open_mjpeg,
                  HomeAssistantView=object, KEY_HASS_USER="user", KEY_HASS="hass",
                  EufySecurityCamera=Camera, HomeAssistantError=ValueError,
                  get_camera_from_entity_id=lambda hass, entity: camera)
        exec(compile(ast.Module(body=[definition], type_ignores=[]), str(path), "exec"), ns)

        class Request(dict):
            app = {"hass": object()}
            query = {"attempt_id": "a" * 32}

        request = Request(user=SimpleNamespace(id="other" if mode == "wrong_owner" else "owner",
                                               is_admin=mode != "non_admin"))
        view = ns["OwnedPreviewView"]()
        errors = {"non_admin": "HTTPForbidden", "wrong_owner": "HTTPConflict",
                  "busy": "HTTPConflict", "no_boundary": "HTTPBadGateway"}
        acquired = mode in {"owner", "no_boundary", "disconnect"}
        if mode in errors:
            with pytest.raises(errors_by_name[errors[mode]]):
                await view.get(request, "camera.fixture")
        else:
            response = await view.get(request, "camera.fixture")
            assert response.headers["Content-Type"] == "text/event-stream"
            if mode == "owner":
                assert response.parts[0] == b"event: boundary\ndata: fixture_boundary\n\n"
                assert b"".join(base64.b64decode(part[6:].strip()) for part in response.parts[1:]) == delimiter + jpeg
        assert camera._active_proxy_viewers == int(mode == "busy")
        assert activity == (["open", "close"] if acquired else [])
        if acquired:
            camera._stop_owned_preview.assert_awaited_once_with(*owner)
        else:
            camera._stop_owned_preview.assert_not_called()

    asyncio.run(exercise())


def test_owned_start_accepts_only_correlated_media_and_disconnect_retires_input():
    from collections import deque
    import logging

    class PreviewInput:
        def __init__(self, attempt):
            self.attempt = attempt
            self.feed = Mock()
            self.close = Mock()

    async def exercise():
        status = SimpleNamespace(IDLE="idle", STREAMING="streaming", PREPARING="preparing")
        path = "custom_components/eufy_security/eufy_security_api/camera.py"
        namespace = dict(asyncio=asyncio, StreamStatus=status, OwnedPreviewInput=PreviewInput,
                         StreamProvider=SimpleNamespace(P2P="p2p"), Event=object,
                         _LOGGER=logging.getLogger("test"))
        start = method(path, "start_livestream", namespace)
        started = method(path, "_handle_livestream_started", namespace)
        receive = method(path, "_handle_livestream_video_data_received", namespace)
        retire = method(path, "retire_owned_preview_on_disconnect", namespace)
        camera = SimpleNamespace(
            _stream_start_lock=asyncio.Lock(), _stream_generation=0, _p2p_start_attempt=None,
            _owned_preview_input=None, _p2p_start_failed=False, stream_status=status.IDLE,
            api=SimpleNamespace(queued_c31_livestream=True), p2p_started_event=asyncio.Event(),
            p2p_streamer=SimpleNamespace(start=AsyncMock()), video_queue=deque(),
            notify_state_update=Mock(), _initiate_start_stream=AsyncMock(),
        )
        attempt = "a" * 32
        packet = SimpleNamespace(data={"buffer": {"data": [1, 2]}, "metadata": {"videoCodec": "H264"}})

        async def initiate(owner_id):
            camera.stream_status = status.PREPARING
            camera._p2p_start_attempt = owner_id
            await started(camera, SimpleNamespace(data={"startAttempt": "b" * 32}))
            await receive(camera, packet)
            camera._owned_preview_input.feed.assert_not_called()
            await started(camera, SimpleNamespace(data={"startAttempt": owner_id}))
            await receive(camera, packet)
            return True

        camera._initiate_queued_c31_start = initiate
        assert await start(camera, on_admitted=lambda: None, attempt_id=attempt)
        queue = camera._owned_preview_input
        assert queue.attempt == attempt and not camera.video_queue
        queue.feed.assert_called_once_with([1, 2], "H264")
        camera.p2p_streamer.start.assert_not_called()
        assert camera.stream_future is None and camera.stream_checker is None

        retire(camera)
        await receive(camera, packet)
        queue.close.assert_called_once()
        assert camera._owned_preview_input is None and camera._p2p_start_attempt is None
        assert camera.stream_status == status.IDLE and camera._stream_generation == 1
        camera.notify_state_update.assert_called_once()
        camera.api.queued_c31_livestream = False
        assert not await start(camera, on_admitted=lambda: None, attempt_id="c" * 32)
        camera._initiate_start_stream.assert_not_called()

        camera.api.queued_c31_livestream = True

        async def reopen(owner_id):
            camera.stream_status = status.PREPARING
            camera._p2p_start_attempt = owner_id
            camera.p2p_started_event.clear()
            camera._p2p_start_failed = False
            await started(camera, SimpleNamespace(data={"startAttempt": attempt}))
            await receive(camera, packet)
            camera._owned_preview_input.feed.assert_not_called()
            await started(camera, SimpleNamespace(data={"startAttempt": owner_id}))
            await receive(camera, packet)
            return True

        camera._initiate_queued_c31_start = reopen
        assert await start(camera, on_admitted=lambda: None, attempt_id="c" * 32)
        assert camera._owned_preview_input is not queue
        camera._owned_preview_input.feed.assert_called_once_with([1, 2], "H264")
        queue.feed.assert_called_once()

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("model", "station_model", "ready", "expected_starts"),
    [("T8417", "T9000", True, 1), ("T8417", "T9000", False, 1),
     ("T8417", "T8030", True, 0), ("T8423", "T9000", True, 0)],
)
def test_single_attempt_live_requires_t8417_and_homebase_pro(model, station_model, ready, expected_starts):
    async def exercise():
        idle = SimpleNamespace(IDLE="idle")
        start = method(
            "custom_components/eufy_security/camera.py", "_start_livestream",
            dict(asyncio=asyncio, contextlib=contextlib, ServiceValidationError=ValueError,
                 StreamStatus=idle, _C31_LIVE_ADMISSION_SECONDS=5),
        )
        product = SimpleNamespace(
            model=model, properties={"stationSerialNumber": "T9000fixture"}, stream_status=idle.IDLE,
            start_livestream=AsyncMock(return_value=True),
            wait_for_live_relay=AsyncMock(return_value=ready),
        )
        entity = SimpleNamespace(
            product=product, coordinator=SimpleNamespace(
                available=True, stations={"T9000fixture": SimpleNamespace(model=station_model)},
                _snapshot_session_lock=asyncio.Lock(),
            ),
            _scheduled_snapshot_lock=asyncio.Lock(), _cancel_pending_stream_stop=Mock(),
            _retire_failed_stream_start=AsyncMock(), async_write_ha_state=Mock(),
            is_streaming=False,
        )
        if ready and expected_starts:
            await start(entity, single_attempt=True)
        else:
            with pytest.raises(ValueError):
                await start(entity, single_attempt=True)
        if expected_starts:
            product.start_livestream.assert_awaited_once_with(single_attempt=True)
            product.wait_for_live_relay.assert_awaited_once()
        else:
            product.start_livestream.assert_not_awaited()
            product.wait_for_live_relay.assert_not_awaited()
        assert entity._retire_failed_stream_start.await_count == int(expected_starts and not ready)

    asyncio.run(exercise())


def test_single_attempt_product_start_uses_exclusive_p2p_and_disables_reopen():
    async def exercise():
        start = method(
            "custom_components/eufy_security/eufy_security_api/camera.py", "start_livestream",
            dict(asyncio=asyncio, StreamProvider=SimpleNamespace(P2P="p2p"),
                 StreamStatus=SimpleNamespace(STREAMING="streaming")),
        )
        product = SimpleNamespace(
            _stream_start_lock=asyncio.Lock(), _stream_generation=1,
            _initiate_start_stream=AsyncMock(return_value=True),
            p2p_streamer=SimpleNamespace(start=AsyncMock()), _check_live_stream=AsyncMock(),
        )
        assert await start(product, single_attempt=True)
        await asyncio.gather(product.stream_future, product.stream_checker)
        product._initiate_start_stream.assert_awaited_once_with("p2p", exclusive=True)
        product._check_live_stream.assert_awaited_once_with(restart_on_relay_error=False)
        assert product._live_relay_start[0] == 1

    asyncio.run(exercise())


def test_explicit_mjpeg_live_request_does_not_fall_back_to_a_saved_still():
    # The HTTP exception takes a keyword-only text argument.
    class ValueErrorWithText(ValueError):
        def __init__(self, *, text):
            super().__init__(text)

    async def verify():
        handle = method(
            "custom_components/eufy_security/camera.py", "handle_async_mjpeg_stream",
            dict(HTTPServiceUnavailable=ValueErrorWithText),
        )
        camera = SimpleNamespace(stream_source=AsyncMock(return_value=None))
        with pytest.raises(ValueErrorWithText, match="No active video source"):
            await handle(camera, SimpleNamespace(query={"live_only": "1"}))

    asyncio.run(verify())


def test_owned_c31_mjpeg_uses_direct_encoder_and_requires_the_matching_attempt():
    async def exercise():
        handle = method(
            "custom_components/eufy_security/camera.py", "handle_async_mjpeg_stream",
            dict(ServiceValidationError=ValueError),
        )
        owner = (("admin", "a" * 32), object())
        camera = SimpleNamespace(
            _owned_preview=owner, _current_owned_preview=lambda: owner,
            _is_direct_live_on_pro=lambda: False, _is_c31_on_pro=lambda: True,
            _async_direct_preview=AsyncMock(return_value="multipart"),
            stream_source=AsyncMock(),
        )
        with pytest.raises(ValueError, match="already reserved"):
            await handle(camera, SimpleNamespace(query={"attempt_id": "b" * 32}))
        request = SimpleNamespace(query={"attempt_id": owner[0][1]})
        assert await handle(camera, request) == "multipart"
        camera._async_direct_preview.assert_awaited_once_with(request, owner)
        camera.stream_source.assert_not_awaited()

    asyncio.run(exercise())


def test_direct_t8173_preview_claims_an_exclusive_stream_without_a_network_relay():
    from collections import deque

    async def exercise():
        class Input:
            def __init__(self, attempt):
                self.attempt = attempt
                self.feed = Mock()

        attempt = "a" * 32
        provider = SimpleNamespace(P2P="p2p")
        status = SimpleNamespace(PREPARING="preparing", STREAMING="streaming", IDLE="idle")
        scope = dict(asyncio=asyncio, StreamProvider=provider, StreamStatus=status,
                     OwnedPreviewInput=Input, Event=object)
        path = "custom_components/eufy_security/eufy_security_api/camera.py"
        start = method(path, "start_livestream", scope)
        receive = method(path, "_handle_livestream_video_data_received", scope)
        lookup = method(path, "owned_preview_input", scope)
        product = SimpleNamespace(
            _stream_start_lock=asyncio.Lock(), _stream_generation=7, _p2p_start_attempt=None,
            _p2p_start_failed=False,
            stream_status=status.PREPARING, p2p_started_event=asyncio.Event(),
            video_queue=deque(), p2p_streamer=SimpleNamespace(start=AsyncMock()),
            _initiate_start_stream=AsyncMock(return_value=True),
        )

        assert await start(product, direct_attempt=attempt)
        product._initiate_start_stream.assert_awaited_once_with(provider.P2P, exclusive=True)
        source = product._owned_preview_input
        assert source.attempt == attempt
        product.p2p_streamer.start.assert_not_called()
        assert product.stream_future is None and product.stream_checker is None
        assert lookup(product, "b" * 32) is None
        assert lookup(product, attempt) is source

        packet = SimpleNamespace(data={"buffer": {"data": [0, 0, 1, 103]},
                                       "metadata": {"videoCodec": "H264"}})
        await receive(product, packet)
        source.feed.assert_not_called()
        product.p2p_started_event.set()
        await receive(product, packet)
        source.feed.assert_called_once_with([0, 0, 1, 103], "H264")
        assert not product.video_queue

    asyncio.run(exercise())


@pytest.mark.parametrize(("width", "height", "quality"), [
    (1280, 720, "HD"), (720, 1280, "HD"), (1280, 719, "SD"), (1279, 720, "SD"),
])
def test_scheduled_still_logs_original_dimensions(width, height, quality, caplog):
    from io import BytesIO
    from PIL import Image

    async def exercise():
        output = BytesIO()
        Image.new("RGB", (width, height)).save(output, "JPEG")
        product = SimpleNamespace(
            properties={}, image_last_updated=None, snapshot_source=None, notify_state_update=lambda: None
        )
        persist = AsyncMock(return_value=True)
        camera = SimpleNamespace(
            product=product, _last_image=None, coordinator=SimpleNamespace(async_persist_snapshot_capture=persist),
            async_update_token=lambda: None, async_write_ha_state=lambda: None,
        )
        commit = method("custom_components/eufy_security/camera.py", "_commit_snapshot_capture", {"datetime": datetime})
        assert await commit(camera, output.getvalue(), datetime.now(timezone.utc), "scheduled_live_capture")
        persist.assert_awaited_once_with(product)

    with caplog.at_level(logging.INFO, logger="test-capture"):
        asyncio.run(exercise())
    assert f"width={width} height={height} quality={quality}" in caplog.text


@pytest.mark.parametrize(("model", "station_model", "expected"), [
    ("T8417", "T9000", True),
    ("T8419", "T9000", True),
    ("T8173", "T9000", True),
    ("T8417", "T8030", False),
    ("T8419", "T8030", False),
    ("T8423", "T9000", False),
])
def test_owned_preview_admits_only_verified_direct_homebase_models(model, station_model, expected):
    async def exercise():
        camera = make_owned_preview_fixture()
        camera.product.model = model
        camera.coordinator.stations["hub"].model = station_model
        assert camera._supports_owned_preview() is expected
        if expected:
            await camera._start_owned_preview("admin", "a" * 32)
            camera._start_livestream.assert_awaited_once_with(attempt_id="a" * 32)
        else:
            with pytest.raises(ValueError, match="unavailable"):
                await camera._start_owned_preview("admin", "a" * 32)
            camera._start_livestream.assert_not_awaited()

    asyncio.run(exercise())


def test_owned_east_360_preview_is_exact_and_cancels_before_a_queued_start():
    async def exercise():
        camera = make_owned_preview_fixture()
        camera.entity_id = "camera.east_360"
        camera.product.model = "T8423"
        camera.product.serial_no = "fixture"
        assert camera._supports_owned_preview() is False
        camera.product.properties["stationSerialNumber"] = "fixture"
        assert camera._supports_owned_preview() is True
        camera.entity_id = "camera.west_360"
        assert camera._supports_owned_preview() is False
        camera.entity_id = "camera.east_360"

        waiting = asyncio.Event()
        admission = asyncio.Event()
        dispatch = AsyncMock()

        async def start_livestream(**kwargs):
            waiting.set()
            await admission.wait()
            await dispatch(**kwargs)

        camera._start_livestream = start_livestream
        attempt = "a" * 32
        task = asyncio.create_task(camera._start_owned_preview("owner", attempt))
        await waiting.wait()
        await camera._stop_owned_preview("owner", attempt)
        admission.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        dispatch.assert_not_called()
        assert camera._current_owned_preview() is None

    asyncio.run(exercise())
