"""Full-inventory freshness, staggering, user ownership and retry fairness."""
import ast
import asyncio
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace, MethodType
from unittest.mock import AsyncMock
import importlib.util
spec=importlib.util.spec_from_file_location("power_snapshot",Path(__file__).resolve().parents[1]/"custom_components/eufy_security/snapshot.py")
power_snapshot=importlib.util.module_from_spec(spec);spec.loader.exec_module(power_snapshot)

ROOT = Path(__file__).resolve().parents[1]
STATUS = SimpleNamespace(IDLE='idle', STREAMING='streaming')


def harness():
    fake_asyncio = SimpleNamespace(timeout=asyncio.timeout, sleep=AsyncMock())
    ns = dict(asyncio=fake_asyncio, datetime=datetime, timedelta=timedelta, timezone=timezone,
              StreamStatus=STATUS, is_valid_snapshot=lambda value: value == b'frame',
              product_snapshot_bytes=lambda product: product.picture,
              snapshot_source_has_capture_time=lambda source: source == 'capture',
              background_capture_has_power=power_snapshot.background_capture_has_power,
              _LOGGER=logging.getLogger('test'))
    tree = ast.parse((ROOT/'custom_components/eufy_security/coordinator.py').read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name == '_refresh_due_camera_snapshots')
    exec(compile(ast.Module(body=[node],type_ignores=[]),'coordinator.py','exec'),ns)
    clock=[10000.0]
    owner=SimpleNamespace(available=True, devices={}, camera_snapshot_refreshers=[],
        async_physical_capture_blocked=AsyncMock(return_value=False),
        _scheduled_snapshot_attempts={},_pro_evidence_lock=asyncio.Lock(),_snapshot_session_lock=asyncio.Lock(),hass=SimpleNamespace(loop=SimpleNamespace(time=lambda:clock[0])))
    calls=[]
    def add(serial, hours=20, *, source='capture', present=True, connected=True, state='idle', result=False):
        product=SimpleNamespace(serial_no=serial,properties={'connected':connected},stream_status=state,
            image_last_updated=datetime.now(timezone.utc)-timedelta(hours=hours),snapshot_source=source,picture=b'frame')
        async def refresh(entity, *, force):
            calls.append((serial,force))
            if isinstance(result,Exception):raise result
            return result
        entity=SimpleNamespace(product=product)
        callback=MethodType(refresh,entity)
        owner.camera_snapshot_refreshers.append(callback)
        if present:owner.devices[serial]=product
        return product
    return ns[node.name],owner,add,calls,clock,fake_asyncio


def test_rollout_guard_keeps_due_capture_unattempted_and_release_resumes():
    async def exercise():
        run, owner, add, calls, *_ = harness()
        add("due", hours=27, result=True)
        owner.async_physical_capture_blocked.return_value = True
        assert await run(owner) == {"attempted": 0, "captured": 0, "deferred": True}
        assert calls == [] and owner._scheduled_snapshot_attempts == {}
        # The marker can also become active while waiting for admission.
        owner.async_physical_capture_blocked.side_effect = [False, True]
        assert await run(owner) == {"attempted": 0, "captured": 0, "deferred": True}
        assert calls == []
        owner.async_physical_capture_blocked.side_effect = None
        owner.async_physical_capture_blocked.return_value = False
        assert await run(owner) == {"attempted": 1, "captured": 1, "deferred": False}
        assert calls == [("due", False)]
    asyncio.run(exercise())


def test_startup_still_queries_saved_index_without_dispatching_physical_capture():
    async def exercise():
        run, owner, add, calls, *_ = harness()
        add("due-at-startup", hours=27, result=True)
        owner.async_physical_capture_blocked.return_value = True
        owner.refresh_latest_snapshots = AsyncMock(return_value={
            "updated": 0, "unchanged": 1, "indexed_events": 1,
        })
        owner._refresh_due_camera_snapshots = MethodType(run, owner)
        sleeps = []

        async def sleep(seconds):
            sleeps.append(seconds)
            if len(sleeps) == 2:
                raise asyncio.CancelledError

        ns = dict(asyncio=SimpleNamespace(sleep=sleep, timeout=asyncio.timeout,
            CancelledError=asyncio.CancelledError, TimeoutError=TimeoutError),
            _LOGGER=logging.getLogger("test"), WebSocketConnectionException=ConnectionError)
        filename = ROOT / "custom_components/eufy_security/coordinator.py"
        tree = ast.parse(filename.read_text())
        node = next(n for n in ast.walk(tree)
                    if isinstance(n, ast.AsyncFunctionDef) and n.name == "_daily_snapshot_loop")
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(filename), "exec"), ns)
        await ns[node.name](owner)
        owner.refresh_latest_snapshots.assert_awaited_once_with(source="cloud", recover_missing=False)
        assert sleeps == [60, 1800]
        assert calls == []
    asyncio.run(exercise())


def test_attempt_cap_cooldown_and_oldest_first_keep_failed_cameras_from_starving_others():
    async def exercise():
        run,owner,add,calls,clock,api=harness()
        for i in range(6):add(str(i),hours=30-i,result=ValueError('bad frame') if i==0 else False)
        add('fresh',hours=1,result=True)
        add('retired',hours=99,present=False)
        add('offline',hours=99,connected=False)
        result=await run(owner)
        assert result == {'attempted':3,'captured':0,'deferred':False}
        assert calls == [('0',False),('1',False),('2',False)]
        assert api.sleep.await_count == 2
        clock[0]+=1800
        await run(owner)
        assert calls[-3:] == [('3',False),('4',False),('5',False)]
        assert len(calls)==6
        # Failed devices are eligible again after two hours, rather than forever excluded.
        clock[0]+=7200
        await run(owner)
        assert calls[-3:] == [('0',False),('1',False),('2',False)]
    asyncio.run(exercise())


def test_background_never_borrows_or_stops_a_user_stream_and_defers_busy_pro():
    async def exercise():
        run,owner,add,calls,*_=harness()
        active=add('user-view',state=STATUS.STREAMING)
        add('old')
        assert (await run(owner))['deferred'] and not calls
        active.stream_status=STATUS.IDLE
        await owner._pro_evidence_lock.acquire()
        assert (await run(owner))['deferred'] and not calls
        owner._pro_evidence_lock.release()
        owner.available=False
        assert (await run(owner))['deferred'] and not calls
    asyncio.run(exercise())


def test_unknown_future_and_naive_dates_are_recovered_without_guessing_freshness():
    async def exercise():
        run,owner,add,calls,*_=harness()
        add('replayed',hours=0,source='push_cache',result=True)
        future=add('future',result=True);future.image_last_updated=datetime.now(timezone.utc)+timedelta(days=1)
        naive=add('naive',result=True);naive.image_last_updated=(datetime.now(timezone.utc)-timedelta(hours=20)).replace(tzinfo=None)
        summary=await run(owner)
        assert summary['captured']==3 and len(calls)==3
    asyncio.run(exercise())


def test_stream_opened_between_cameras_stops_the_batch():
    async def exercise():
        run,owner,add,calls,*_=harness()
        first=add('first',hours=30,result=True)
        add('second',hours=25,result=True)
        original=owner.camera_snapshot_refreshers[0]
        async def open_view(entity,*,force):
            value=await original(force=force)
            first.stream_status=STATUS.STREAMING
            return value
        owner.camera_snapshot_refreshers[0]=MethodType(open_view,original.__self__)
        summary=await run(owner)
        assert summary == {'attempted':1,'captured':1,'deferred':True}
        assert calls==[('first',False)]
    asyncio.run(exercise())


def test_cloud_failure_does_not_disable_still_maintenance_or_create_extra_workers():
    async def exercise():
        sleep_calls=[]
        async def sleep(seconds):
            sleep_calls.append(seconds)
            if len(sleep_calls)==2:raise asyncio.CancelledError
        ns=dict(asyncio=SimpleNamespace(sleep=sleep,timeout=asyncio.timeout,CancelledError=asyncio.CancelledError,TimeoutError=TimeoutError),
                _LOGGER=logging.getLogger('test'),WebSocketConnectionException=ConnectionError)
        tree=ast.parse((ROOT/'custom_components/eufy_security/coordinator.py').read_text())
        node=next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name=='_daily_snapshot_loop')
        exec(compile(ast.Module(body=[node],type_ignores=[]),'coordinator.py','exec'),ns)
        owner=SimpleNamespace(hass=SimpleNamespace(loop=SimpleNamespace(time=lambda:1000)),
            refresh_latest_snapshots=AsyncMock(side_effect=RuntimeError('cloud unavailable')),
            _refresh_due_camera_snapshots=AsyncMock(return_value={'attempted':1,'captured':1,'deferred':False}))
        await ns[node.name](owner)
        owner._refresh_due_camera_snapshots.assert_awaited_once()
        assert sleep_calls==[60,1800]
    asyncio.run(exercise())


def test_sixteen_persistent_failures_all_get_a_turn_before_earlier_retries():
    async def exercise():
        run,owner,add,calls,clock,*_=harness()
        for index in range(16):add(str(index),hours=50-index,result=False)
        for _ in range(6):
            await run(owner)
            clock[0]+=1800
        assert {serial for serial,_ in calls} == {str(index) for index in range(16)}
        assert [serial for serial,_ in calls[:16]] == [str(index) for index in range(16)]
    asyncio.run(exercise())


def test_user_start_on_another_camera_serializes_with_the_inventory_check():
    async def exercise():
        run,owner,add,calls,*_=harness()
        first=add('snapshot',hours=30)
        user=add('user',hours=0)
        await owner._snapshot_session_lock.acquire()
        scheduled=asyncio.create_task(run(owner));await asyncio.sleep(0)
        assert not scheduled.done() and not calls
        # The user completes startup while holding the shared session lock.
        user.stream_status=STATUS.STREAMING
        owner._snapshot_session_lock.release()
        assert (await scheduled)['deferred'] and not calls
    asyncio.run(exercise())


def test_privacy_disabled_cameras_are_never_woken_by_maintenance():
    async def exercise():
        run,owner,add,calls,*_=harness()
        private=add('privacy',hours=99);private.properties['enabled']=False
        add('allowed',hours=20,result=True)
        assert (await run(owner))['captured']==1
        assert calls==[('allowed',False)]
    asyncio.run(exercise())


def test_worker_ownership_is_published_on_start_and_completion_only_to_current_cameras():
    async def exercise():
        tree=ast.parse((ROOT/'custom_components/eufy_security/coordinator.py').read_text())
        names={'_start_daily_snapshot_task','_publish_snapshot_maintenance_state'}
        nodes=[n for n in ast.walk(tree) if isinstance(n,ast.FunctionDef) and n.name in names]
        for n in nodes:n.decorator_list=[]
        ns={};exec(compile(ast.Module(body=nodes,type_ignores=[]),'coordinator.py','exec'),ns)
        gate=asyncio.Event();published=[]
        class Entity:
            def __init__(self,serial):self.product=SimpleNamespace(serial_no=serial);self.hass=object()
            async def refresh(self,**_):pass
            def async_write_ha_state(self):published.append((self.product.serial_no,not owner._daily_snapshot_task.done()))
        current,retired=Entity('current'),Entity('retired')
        async def loop():await gate.wait()
        owner=SimpleNamespace(_daily_snapshot_task=None,_snapshot_maintenance_unloading=False,
            _daily_snapshot_loop=loop,devices={'current':current.product},
            camera_snapshot_refreshers=[current.refresh,retired.refresh],
            hass=SimpleNamespace(async_create_background_task=lambda coroutine,_:asyncio.create_task(coroutine)))
        owner._publish_snapshot_maintenance_state=MethodType(ns['_publish_snapshot_maintenance_state'],owner)
        ns['_start_daily_snapshot_task'](owner)
        assert published==[('current',True)]
        gate.set();await owner._daily_snapshot_task;await asyncio.sleep(0)
        assert published==[('current',True),('current',False)]
        owner._snapshot_maintenance_unloading=True;owner._publish_snapshot_maintenance_state()
        assert len(published)==2
    asyncio.run(exercise())


def test_critically_low_battery_is_skipped_and_recovers_without_manual_reset():
    async def exercise():
        run,owner,add,calls,clock,*_=harness()
        battery=add("solar",hours=99,result=True)
        battery.properties["battery"]=5
        add("mains",hours=20,result=True)
        assert (await run(owner))["attempted"]==1
        assert calls==[("mains",False)]
        assert "solar" not in owner._scheduled_snapshot_attempts
        battery.properties["battery"]=11
        assert (await run(owner))["captured"]==1
        assert calls[-1]==("solar",False)
    asyncio.run(exercise())


def test_power_guard_does_not_treat_unknown_or_invalid_levels_as_dead():
    for value in (None,"unavailable","unknown",True,-1,101,float("nan")):
        assert power_snapshot.background_capture_has_power({"battery":value})
    for value in (0,2,5,10,"5"):
        assert not power_snapshot.background_capture_has_power({"battery":value})
