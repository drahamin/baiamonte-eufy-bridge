"""Full-inventory freshness, staggering, user ownership and retry fairness."""
import ast
import asyncio
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace, MethodType
from unittest.mock import AsyncMock

ROOT = Path(__file__).resolve().parents[1]
STATUS = SimpleNamespace(IDLE='idle', STREAMING='streaming')


def harness():
    fake_asyncio = SimpleNamespace(timeout=asyncio.timeout, sleep=AsyncMock())
    ns = dict(asyncio=fake_asyncio, datetime=datetime, timedelta=timedelta, timezone=timezone,
              StreamStatus=STATUS, is_valid_snapshot=lambda value: value == b'frame',
              product_snapshot_bytes=lambda product: product.picture,
              snapshot_source_has_capture_time=lambda source: source == 'capture',
              _LOGGER=logging.getLogger('test'))
    tree = ast.parse((ROOT/'custom_components/eufy_security/coordinator.py').read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name == '_refresh_due_camera_snapshots')
    exec(compile(ast.Module(body=[node],type_ignores=[]),'coordinator.py','exec'),ns)
    clock=[10000.0]
    owner=SimpleNamespace(available=True, devices={}, camera_snapshot_refreshers=[],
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
