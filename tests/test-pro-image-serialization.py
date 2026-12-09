"""Pro image reads share the evidence slot and cannot invent newer pixels."""
import ast
import asyncio
from pathlib import Path
from types import MethodType,SimpleNamespace
from unittest.mock import AsyncMock
import pytest
ROOT=Path(__file__).parents[1]
node=next(n for n in ast.walk(ast.parse((ROOT/"custom_components/eufy_security/coordinator.py").read_text())) if isinstance(n,ast.AsyncFunctionDef) and n.name=="_download_evidence_image")
namespace={"asyncio":asyncio};exec(compile(ast.Module(body=[node],type_ignores=[]),"pro-images","exec"),namespace)
def setup(download=None):
    c=SimpleNamespace(_pro_image_cache={},_pro_evidence_lock=asyncio.Lock(),_buffer_bytes=lambda b:b,_valid_snapshot=lambda b:isinstance(b,bytes) and b.startswith(b"image"))
    c.read=MethodType(namespace["_download_evidence_image"],c)
    station=SimpleNamespace(model="T9000",serial_no="synthetic",download_image=download or AsyncMock(return_value={"data":b"image-data"}))
    return c,station

def test_parallel_same_event_download_is_coalesced_and_event_path_reuse_is_not():
    async def exercise():
        c,station=setup()
        first,second=await asyncio.gather(c.read(station,"path",event_id="one"),c.read(station,"path",event_id="one"))
        assert first==second and station.download_image.await_count==1
        await c.read(station,"path",event_id="two")
        assert station.download_image.await_count==2
        assert not c._pro_evidence_lock.locked()
    asyncio.run(exercise())

def test_existing_recording_read_blocks_image_hardware_until_slot_is_free():
    async def exercise():
        c,station=setup();await c._pro_evidence_lock.acquire()
        pending=asyncio.create_task(c.read(station,"path",event_id="one"))
        for _ in range(4):await asyncio.sleep(0)
        station.download_image.assert_not_awaited()
        c._pro_evidence_lock.release()
        await pending;station.download_image.assert_awaited_once()
        assert not c._pro_evidence_lock.locked()
    asyncio.run(exercise())

def test_cancelled_queued_image_does_not_release_someone_elses_slot():
    async def exercise():
        c,station=setup();await c._pro_evidence_lock.acquire()
        task=asyncio.create_task(c.read(station,"path",event_id="one"))
        for _ in range(4):await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):await task
        assert c._pro_evidence_lock.locked()
        station.download_image.assert_not_awaited();c._pro_evidence_lock.release()
    asyncio.run(exercise())

def test_failed_image_never_enters_cache_and_releases_slot():
    async def exercise():
        c,station=setup(AsyncMock(return_value={"data":b"bad-data"}))
        with pytest.raises(ValueError):await c.read(station,"path",event_id="one")
        assert not c._pro_image_cache and not c._pro_evidence_lock.locked()
        station.download_image.side_effect=RuntimeError("failed")
        with pytest.raises(RuntimeError):await c.read(station,"path",event_id="one")
        assert not c._pro_evidence_lock.locked()
    asyncio.run(exercise())

def test_image_cache_has_entry_and_byte_caps_and_expires_without_retimestamping():
    async def exercise():
        c,station=setup(AsyncMock(return_value={"data":b"image"+bytes(2*1024*1024-5)}))
        for i in range(12):await c.read(station,str(i),event_id=str(i))
        assert len(c._pro_image_cache)<=8 and sum(row[2] for row in c._pro_image_cache.values())<=8*1024*1024
        key=next(iter(c._pro_image_cache));_,picture,size=c._pro_image_cache[key]
        c._pro_image_cache[key]=(asyncio.get_running_loop().time()-61,picture,size)
        calls=station.download_image.await_count
        await c.read(station,key[2],event_id=key[1])
        assert station.download_image.await_count==calls+1
        assert "captured_at" not in picture
    asyncio.run(exercise())

def test_s380_keeps_native_download_behavior_and_is_not_blocked_by_pro():
    async def exercise():
        c,station=setup();station.model="T8030";await c._pro_evidence_lock.acquire()
        result=await c.read(station,"path",event_id="one")
        assert result["data"]==b"image-data" and c._pro_evidence_lock.locked() and not c._pro_image_cache
        c._pro_evidence_lock.release()
    asyncio.run(exercise())


def test_pro_download_budget_matches_helper_while_s380_keeps_existing_timeout():
    async def exercise():
        source=ROOT/"custom_components/eufy_security/eufy_security_api/product.py"
        node=next(n for n in ast.walk(ast.parse(source.read_text())) if isinstance(n,ast.AsyncFunctionDef) and n.name=="download_image")
        budgets=[]
        async def wait_for(future,timeout):budgets.append(timeout);return await future
        ns={"asyncio":SimpleNamespace(get_running_loop=asyncio.get_running_loop,wait_for=wait_for)}
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(source),"exec"),ns)
        for model in ["T9000","T8030"]:
            product=SimpleNamespace(model=model,serial_no="synthetic",commands=["stationDownloadImage"],_image_download_future=None)
            async def respond(serial,file):product._image_download_future.set_result({"data":b"image"})
            product.api=SimpleNamespace(download_image=respond)
            assert await ns["download_image"](product,"path")=={"data":b"image"}
            assert product._image_download_future is None and product._image_download_file is None
        assert budgets==[63,45]
    asyncio.run(exercise())
