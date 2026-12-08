"""Actual queued media must reach the decoder with its initial AVC keyframe."""
import ast
import asyncio
import importlib.util
import logging
from collections import OrderedDict
from fractions import Fraction
from io import BytesIO
from pathlib import Path
from types import MethodType, SimpleNamespace
import av
from PIL import Image

ROOT=Path(__file__).parents[1]
SOURCE=ROOT/"custom_components/eufy_security/eufy_security_api/web_socket_client.py"
NAMESPACE={"asyncio":asyncio,"_LOGGER":logging.getLogger("test.media.order"),"DeviceNotInitializedYetException":type("EarlyEvent",(Exception,),{})}
TREE=ast.parse(SOURCE.read_text())
METHODS=[n for n in ast.walk(TREE) if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and n.name in {"_queue_event","_process_events"}]
exec(compile(ast.Module(body=METHODS,type_ignores=[]),str(SOURCE),"exec"),NAMESPACE)

def client(callback=None):
    c=SimpleNamespace(_pending_events=OrderedDict(),_event_ready=asyncio.Event(),_event_media_sizes={},_pending_media_bytes=0,_ordered_event_seq=0,_dropped_media=0,_event_errors=0,message_callback=callback)
    c.queue=MethodType(NAMESPACE["_queue_event"],c)
    c.process=MethodType(NAMESPACE["_process_events"],c)
    return c

def event(kind,data=None,**fields):
    value={"source":"device","serialNumber":"synthetic","event":kind,**fields}
    if data is not None:value["buffer"]={"data":list(data)}
    return {"type":"event","event":value}

def test_state_updates_still_coalesce_while_media_and_lifecycle_keep_order():
    c=client()
    for value in range(1000):c.queue(event("property changed",name="battery",value=value))
    assert len(c._pending_events)==1
    assert next(iter(c._pending_events.values()))["event"]["value"]==999
    for kind,data in [("livestream started",None),("livestream video data",b"SPS-IDR"),("livestream video data",b"P-frame"),("livestream stopped",None)]:c.queue(event(kind,data))
    assert [p["event"]["event"] for p in list(c._pending_events.values())[1:]]==["livestream started","livestream video data","livestream video data","livestream stopped"]

def test_media_bytes_and_total_pending_events_remain_bounded():
    c=client();c.queue(event("livestream video data",[0]*(4*1024*1024)))
    c.queue(event("livestream video data",b"extra"))
    assert c._pending_media_bytes==4*1024*1024 and len(c._pending_events)==1 and c._dropped_media==1
    c=client();c.queue(event("property changed",name="battery",value=10))
    for _ in range(512):c.queue(event("livestream video data",b"x"))
    assert len(c._pending_events)==512 and c._pending_media_bytes==512
    assert all(len(key)==5 for key in c._pending_events)

def test_real_h264_burst_survives_the_event_queue_and_decodes_a_still():
    spec=importlib.util.spec_from_file_location("queue_snapshot",ROOT/"custom_components/eufy_security/eufy_security_api/hevc_snapshot.py")
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    encoder=av.CodecContext.create("libx264","w")
    encoder.width=64;encoder.height=48;encoder.pix_fmt="yuv420p";encoder.time_base=Fraction(1,15)
    encoder.options={"preset":"ultrafast","tune":"zerolatency","x264-params":"keyint=30:min-keyint=30:scenecut=0"}
    packets=[]
    for number in range(3):
        frame=av.VideoFrame(64,48,"yuv420p");frame.pts=number;frame.time_base=Fraction(1,15)
        for plane in frame.planes:plane.update(bytes(plane.buffer_size))
        packets.extend(bytes(packet) for packet in encoder.encode(frame))
    packets.extend(bytes(packet) for packet in encoder.encode(None))
    assert len(packets)>=2
    async def run():
        capture=module.VideoSnapshot("h264");received=[];drained=asyncio.Event()
        async def receive(payload):
            data=bytes(payload["event"]["buffer"]["data"]);received.append(data);capture.feed(data,"H264")
            if len(received)==len(packets):drained.set()
        c=client(receive)
        for packet in packets:c.queue(event("livestream video data",packet))
        worker=asyncio.create_task(c.process())
        try:
            image=await capture.image(timeout=2)
            await asyncio.wait_for(drained.wait(),1)
            assert received==packets and c._pending_media_bytes==0
            assert image and Image.open(BytesIO(image)).size==(64,48)
        finally:
            capture.close();worker.cancel();await worker
    asyncio.run(run())
