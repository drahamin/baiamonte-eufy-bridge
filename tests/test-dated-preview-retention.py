"""Dated stills survive undated previews; bootstrap pictures remain available."""
import ast
import asyncio
import datetime
import importlib.util
import logging
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('snapshot_retention_helpers', ROOT/'custom_components/eufy_security/snapshot.py')
helpers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helpers)
IMAGE = b'\xff\xd8\xff' + b'captured' * 200
PREVIEW = b'\xff\xd8\xff' + b'preview' * 200


def camera_class():
    class Device:
        async def _handle_property_changed(self,event):
            self.properties[event.data['name']] = event.data['value']
    tree=ast.parse((ROOT/'custom_components/eufy_security/eufy_security_api/camera.py').read_text())
    method=next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name=='_handle_property_changed')
    node=ast.ClassDef(name='Camera',bases=[ast.Name(id='Device',ctx=ast.Load())],keywords=[],body=[method],decorator_list=[])
    namespace=dict(Device=Device,Event=object,datetime=datetime,_LOGGER=logging.getLogger('test'),
        MessageField=SimpleNamespace(NAME=SimpleNamespace(value='name'),VALUE=SimpleNamespace(value='value'),PICTURE=SimpleNamespace(value='picture')),
        dated_picture_evidence=helpers.dated_picture_evidence,product_snapshot_bytes=helpers.product_snapshot_bytes,snapshot_source_has_capture_time=helpers.snapshot_source_has_capture_time)
    exec(compile(ast.fix_missing_locations(ast.Module(body=[node],type_ignores=[])),'camera.py','exec'),namespace)
    return namespace['Camera']


def test_undated_previews_cannot_replace_dated_pixels_or_capture_time():
    async def exercise():
        for source in ('explicit_live_capture:h264_direct','disk_cache:scheduled_live_capture:homebase_pro_rtc','homebase_pro_aic'):
            camera=camera_class()();before=datetime.datetime.now(datetime.timezone.utc)
            camera.properties={'picture':{'data':IMAGE}};camera.picture_bytes=IMAGE
            camera.image_last_updated=before;camera.snapshot_source=source
            await camera._handle_property_changed(SimpleNamespace(data={'name':'picture','value':{'data':PREVIEW}}))
            assert camera.properties['picture']['data']==IMAGE
            assert camera.image_last_updated==before and camera.snapshot_source==source
            await camera._handle_property_changed(SimpleNamespace(data={'name':'battery','value':91}))
            assert camera.properties['battery']==91
    asyncio.run(exercise())


def test_undated_or_missing_existing_image_accepts_bootstrap_preview_as_receipt_only():
    async def exercise():
        for source,valid in (('push_event',True),('explicit_live_capture',False)):
            camera=camera_class()();camera.properties={};camera.picture_bytes=IMAGE if valid else None
            camera.image_last_updated=datetime.datetime.now(datetime.timezone.utc);camera.snapshot_source=source
            await camera._handle_property_changed(SimpleNamespace(data={'name':'picture','value':{'data':PREVIEW}}))
            assert camera.properties['picture']['data']==PREVIEW and camera.snapshot_source=='push_event'
            assert helpers.snapshot_source_has_capture_time(camera.snapshot_source) is False
    asyncio.run(exercise())


def test_newer_provider_dated_motion_picture_replaces_a_verified_live_still():
    async def exercise():
        camera=camera_class()();now=datetime.datetime.now(datetime.timezone.utc)
        before=now-datetime.timedelta(hours=2);captured=now-datetime.timedelta(minutes=2)
        camera.properties={'picture':{'data':IMAGE}};camera.picture_bytes=IMAGE
        camera.image_last_updated=before;camera.snapshot_source='explicit_live_capture:h264_direct'
        incoming={'data':{'type':'Buffer','data':list(PREVIEW)},'capturedAt':captured.isoformat(),'source':'homebase_pro_aic'}
        await camera._handle_property_changed(SimpleNamespace(data={'name':'picture','value':incoming}))
        assert camera.properties['picture']['data']==PREVIEW
        assert isinstance(camera.properties['picture']['data'],bytes)
        assert camera.properties['picture']['capturedAt']==incoming['capturedAt']
        assert camera.image_last_updated==captured and camera.snapshot_source=='homebase_pro_aic'
        assert camera.image_last_updated!=now
    asyncio.run(exercise())


def test_old_future_or_invalid_dated_motion_picture_cannot_displace_current_capture():
    async def exercise():
        for age,valid in ((-2,True),(1,True),(-0.1,False)):
            camera=camera_class()();now=datetime.datetime.now(datetime.timezone.utc)
            camera.properties={'picture':{'data':IMAGE}};camera.picture_bytes=IMAGE
            camera.image_last_updated=now-datetime.timedelta(hours=1);camera.snapshot_source='explicit_live_capture'
            incoming={'data':PREVIEW if valid else b'bad','capturedAt':(now+datetime.timedelta(hours=age)).isoformat(),'source':'cloud_cover'}
            await camera._handle_property_changed(SimpleNamespace(data={'name':'picture','value':incoming}))
            assert camera.properties['picture']['data']==IMAGE and camera.snapshot_source=='explicit_live_capture'
    asyncio.run(exercise())


def test_dated_motion_push_timestamp_is_kept_as_event_evidence():
    now=datetime.datetime.now(datetime.timezone.utc)
    stamp=now-datetime.timedelta(seconds=30)
    image={'data':list(PREVIEW),'capturedAt':stamp.isoformat(),'source':'push_motion'}
    parsed=helpers.dated_picture_evidence(image,now)
    assert parsed==(PREVIEW,stamp,'push_motion')
    assert helpers.snapshot_source_has_capture_time(parsed[2]) is True


def test_dated_picture_metadata_survives_initial_inventory_and_reconnect():
    from collections import deque
    class Device:
        def __init__(self,_api,_serial,properties,_metadata,_commands):self.properties=properties
        @property
        def picture_base64(self):return self.properties.get('picture')
        @property
        def is_rtsp_enabled(self):return False
        def set_stream_provider(self,provider):self.stream_provider=provider
    tree=ast.parse((ROOT/'custom_components/eufy_security/eufy_security_api/camera.py').read_text())
    cls=next(n for n in tree.body if isinstance(n,ast.ClassDef) and n.name=='Camera')
    init=next(n for n in cls.body if isinstance(n,ast.FunctionDef) and n.name=='__init__')
    node=ast.ClassDef(name='Camera',bases=[ast.Name(id='Device',ctx=ast.Load())],keywords=[],body=[init],decorator_list=[])
    ns=dict(Device=Device,datetime=datetime,asyncio=asyncio,deque=deque,
        dated_picture_evidence=helpers.dated_picture_evidence,P2PStreamer=lambda _:object(),
        StreamStatus=SimpleNamespace(IDLE='idle'),StreamProvider=SimpleNamespace(P2P='p2p',RTSP='rtsp'),
        MessageField=SimpleNamespace(PICTURE=SimpleNamespace(value='picture')))
    exec(compile(ast.fix_missing_locations(ast.Module(body=[node],type_ignores=[])),'camera.py','exec'),ns)
    stamp=datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(minutes=5)
    image={'data':list(PREVIEW),'capturedAt':stamp.isoformat(),'source':'push_motion'}
    camera=ns['Camera'](None,'camera',{'picture':image},{},[],None,False,False,{})
    assert camera.image_last_updated==stamp and camera.snapshot_source=='push_motion'
    assert camera.properties['picture']['data']==PREVIEW
    assert isinstance(camera.properties['picture']['data'],bytes)
    undated=ns['Camera'](None,'camera',{'picture':{'data':list(PREVIEW)}},{},[],None,False,False,{})
    assert undated.image_last_updated is None and undated.snapshot_source=='push_cache'
