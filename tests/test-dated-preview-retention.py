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
        product_snapshot_bytes=helpers.product_snapshot_bytes,snapshot_source_has_capture_time=helpers.snapshot_source_has_capture_time)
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
