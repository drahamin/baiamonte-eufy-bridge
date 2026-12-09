"""Run actual receive/event workers through close, replacement and failed setup."""
import ast
import asyncio
import logging
from collections import OrderedDict
from pathlib import Path
from typing import Callable,Coroutine,Any,Text
from types import SimpleNamespace
from unittest.mock import AsyncMock
aiohttp=SimpleNamespace(ClientSession=object,ClientWebSocketResponse=object,WSMsgType=SimpleNamespace(TEXT=1,CLOSE=2,CLOSED=3,CLOSING=4,ERROR=5))
import pytest
ROOT=Path(__file__).parents[1]
node=next(n for n in ast.parse((ROOT/"custom_components/eufy_security/eufy_security_api/web_socket_client.py").read_text()).body if isinstance(n,ast.ClassDef))
class BrokenConnection(Exception):pass
namespace=dict(asyncio=asyncio,logging=logging,OrderedDict=OrderedDict,Callable=Callable,Coroutine=Coroutine,Any=Any,Text=Text,aiohttp=aiohttp,WebSocketConnectionException=BrokenConnection,DeviceNotInitializedYetException=LookupError,_LOGGER=logging.getLogger("connection-test"))
exec(compile(ast.Module(body=[node],type_ignores=[]),"connection-test","exec"),namespace)
Client=namespace["WebSocketClient"]
class Socket:
    def __init__(self):self.closed=False;self.messages=asyncio.Queue()
    def __aiter__(self):return self
    async def __anext__(self):
        value=await self.messages.get()
        if value is None:raise StopAsyncIteration
        return value
    async def close(self):self.closed=True;self.messages.put_nowait(None)
class Session:
    def __init__(self):self.sockets=[]
    async def ws_connect(self,*args,**kwargs):
        socket=Socket();self.sockets.append(socket);return socket

def setup(opened=None):
    session=Session();closed=[]
    c=Client("synthetic",3000,session,opened,AsyncMock(),closed.append,None)
    return c,session,closed

def test_repeated_connect_does_not_spawn_duplicate_workers():
    async def exercise():
        c,session,closed=setup();await c.connect()
        receiver,worker=c.task,c.event_task
        await c.connect()
        assert c.task is receiver and c.event_task is worker and len(session.sockets)==1
        await c.disconnect()
        assert receiver.done() and worker.done() and session.sockets[0].closed
        assert c.task is c.event_task is c.socket is None
        assert closed==[]
    asyncio.run(exercise())

def test_natural_close_reaps_old_worker_and_late_callback_cannot_close_replacement():
    async def exercise():
        c,session,closed=setup();await c.connect()
        receiver,worker=c.task,c.event_task
        c._queue_event({"type":"event","event":{"source":"device","event":"livestream video data","serialNumber":"synthetic","buffer":"YQ=="}})
        session.sockets[0].messages.put_nowait(None)
        await asyncio.wait_for(receiver,1)
        assert worker.done() and session.sockets[0].closed
        assert not c.available and len(closed)==1 and not c._pending_events
        await c.connect();replacement=c.socket;next_worker=c.event_task
        c._on_close(receiver)
        assert c.socket is replacement and c.event_task is next_worker and c.available
        await c.disconnect()
    asyncio.run(exercise())

def test_failed_open_callback_closes_socket_and_awaits_all_workers():
    async def exercise():
        c,session,closed=setup(AsyncMock(side_effect=RuntimeError("setup failed")))
        with pytest.raises(RuntimeError,match="setup failed"):await c.connect()
        assert session.sockets[0].closed and c.task is c.event_task is c.socket is None
        assert not c._pending_events and closed==[]
    asyncio.run(exercise())

def test_transport_error_stops_worker_and_allows_clean_reconnect():
    async def exercise():
        c,session,closed=setup();await c.connect()
        worker,receiver=c.event_task,c.task
        session.sockets[0].messages.put_nowait(SimpleNamespace(type=aiohttp.WSMsgType.ERROR,data=OSError("synthetic")))
        await asyncio.wait_for(receiver,1)
        assert worker.done() and session.sockets[0].closed and len(closed)==1
        await c.connect();assert c.available and len(session.sockets)==2
        await c.disconnect()
    asyncio.run(exercise())


def test_shutdown_from_event_callback_has_no_circular_task_wait():
    async def exercise():
        c,session,closed=setup();finished=asyncio.Event()
        async def shutdown(payload):
            await c.disconnect()
            finished.set()
        c.message_callback=shutdown
        await c.connect();worker,receiver=c.event_task,c.task
        c._queue_event({"type":"event","event":{"source":"device","event":"property changed","serialNumber":"synthetic","name":"enabled","value":True}})
        await asyncio.wait_for(finished.wait(),1)
        await asyncio.wait_for(asyncio.gather(worker,receiver,return_exceptions=True),1)
        assert worker.done() and receiver.done() and session.sockets[0].closed
        assert c.task is c.event_task is c.socket is None
    asyncio.run(exercise())
