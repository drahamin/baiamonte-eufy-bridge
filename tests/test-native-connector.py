"""Native connector privacy, truthful status and crop-selection regressions."""
import ast
import importlib.util
import json
from datetime import date, datetime, timezone
from pathlib import Path
ROOT=Path(__file__).parents[1]
spec=importlib.util.spec_from_file_location("connector",ROOT/"custom_components/eufy_security/native_connector.py")
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)

def test_connector_discards_private_and_malformed_values():
    assert module.connector_info({"transport":[]})=={}
    assert module.connector_info({"transport":"unknown"})=={}
    value={"transport":"native","mode":"auto","fallback_used":True,"read_ms":12000,"roster_status":"loaded","history_read":"combined_ai","station_id":"private","name":"private","endpoint":"private"}
    result=module.connector_info(value)
    assert result=={"transport":"native","mode":"auto","fallback_used":False,"read_ms":12000,"roster_status":"loaded","history_read":"combined_ai"}
    for invalid in [True,-1,60001,"12000",None]:
        assert "read_ms" not in module.connector_info({**value,"read_ms":invalid})
    assert module.connector_info({"transport":"web","fallback_used":True})["fallback_used"] is True

def test_successful_read_requires_known_aware_nonfuture_timestamp():
    for value in [None,"invalid","2026-01-01T00:00:00","2999-01-01T00:00:00Z"]:
        assert module.successful_read_time(value) is None
    assert module.successful_read_time("2026-01-01T00:00:00Z")==datetime(2026,1,1,tzinfo=timezone.utc)

def test_crop_urls_keep_original_source_ordinal_after_filtering():
    tree=ast.parse((ROOT/"custom_components/eufy_security/coordinator.py").read_text())
    node=next(n for n in ast.walk(tree) if isinstance(n,ast.FunctionDef) and n.name=="_add_ai_image_urls")
    node.decorator_list=[];scope={}
    exec(compile(ast.Module(body=[node],type_ignores=[]),"coordinator","exec"),scope)
    for kind,row,index in [("crops",{"image_index":1,"has_image":True},1),("faces",{"position":3,"has_image":True},2),("crops",{"has_image":True},0)]:
        event={"event_id":"opaque","ai":{kind:[row]}}
        scope["_add_ai_image_urls"](event)
        assert row["image_url"]==f"/api/baiamonte_eufy/evidence/opaque/ai/{index}"
    for invalid in [-1,128,True,"1"]:
        row={"image_index":invalid,"has_image":True}
        scope["_add_ai_image_urls"]({"event_id":"opaque","ai":{"crops":[row]}})
        assert "image_url" not in row

def test_panel_asset_version_matches_installed_manifest():
    file=ROOT/"custom_components/eufy_security/panel.py"
    node=next(n for n in ast.parse(file.read_text()).body if isinstance(n,ast.FunctionDef) and n.name=="panel_version")
    scope={"Path":Path,"json":json,"__file__":str(file)}
    exec(compile(ast.Module(body=[node],type_ignores=[]),str(file),"exec"),scope)
    assert scope["panel_version"]()==json.loads(file.with_name("manifest.json").read_text())["version"]


def test_normalized_crops_preserve_original_indexes():
    path=ROOT/"custom_components/eufy_security/evidence.py"
    spec=importlib.util.spec_from_file_location("crop_evidence",path)
    evidence=importlib.util.module_from_spec(spec);spec.loader.exec_module(evidence)
    for normalize in [evidence.local_ai_details,evidence.aic_ai_details]:
        result=normalize({"picture":[None,{"crop_path":"private","detection_type":1}]})
        assert len(result["crops"])==1
        assert result["crops"][0]["image_index"]==1
        assert result["crops"][0]["has_image"]
        assert "private" not in str(result)

def test_missing_roster_and_failed_read_retain_last_success_but_empty_clears():
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from datetime import timedelta
    tree=ast.parse((ROOT/"custom_components/eufy_security/coordinator.py").read_text())
    node=next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name=="search_evidence")
    scope={"date":date,"datetime":datetime,"timezone":timezone,"timedelta":timedelta,"asyncio":asyncio,"connector_info":module.connector_info,"WebSocketConnectionException":ConnectionError,"FailedCommandException":type("CommandFailure",(Exception,),{}),"join_aic_event_data":lambda raw:[],"normalize_face_roster":lambda raw,serial:raw}
    exec(compile(ast.Module(body=[node],type_ignores=[]),"search","exec"),scope)
    async def exercise():
        cache={"people":[{"name":"Alice"}],"updated_at":"2026-01-01T00:00:00Z","roster_updated_at":"2026-01-01T00:00:00Z","status":"loaded"}
        station=SimpleNamespace(serial_no="hub",model="T9000",name="HomeBase",commands=["database_query_aic_events"],database_query_aic_events=AsyncMock(return_value={"personBasicInfoList":[],"connector":{"transport":"native","roster_status":"not_returned"}}),notify_state_update=lambda:None)
        coordinator=SimpleNamespace(available=True,stations={"hub":station},devices={},_pro_evidence_lock=asyncio.Lock(),_homebase_rosters={"hub":cache})
        result=await scope["search_evidence"](coordinator,source="local",homebase_only=True)
        assert result["warnings"]==[]
        retained=coordinator._homebase_rosters["hub"]
        assert retained["people"]==[{"name":"Alice"}]
        assert retained["roster_updated_at"]==cache["roster_updated_at"]
        assert retained["updated_at"]!=cache["updated_at"]
        station.database_query_aic_events.side_effect=RuntimeError("unavailable")
        await scope["search_evidence"](coordinator,source="local",homebase_only=True)
        assert retained["last_attempt_status"]=="unavailable"
        assert retained["people"]==[{"name":"Alice"}]
        station.database_query_aic_events.side_effect=None
        station.database_query_aic_events.return_value={"personBasicInfoList":[],"connector":{"transport":"native","roster_status":"empty"}}
        await scope["search_evidence"](coordinator,source="local",homebase_only=True)
        assert coordinator._homebase_rosters["hub"]["people"]==[]
    asyncio.run(exercise())


def test_pro_diagnostics_expose_success_not_private_roster_or_current_reachability():
    from types import SimpleNamespace
    class Base:
        def __init__(self,coordinator,metadata): self.coordinator=coordinator;self.product=metadata
        @property
        def extra_state_attributes(self): return {"baiamonte_device_key":"opaque"}
    class Metadata:
        @staticmethod
        def parse(station,description): return station
    node=next(n for n in ast.parse((ROOT/"custom_components/eufy_security/sensor.py").read_text()).body if isinstance(n,ast.ClassDef) and n.name=="EufySecurityEvidenceReadSensor")
    scope={"EufySecurityEntity":Base,"SensorEntity":object,"Metadata":Metadata,"EntityCategory":SimpleNamespace(DIAGNOSTIC="diagnostic"),"SensorDeviceClass":SimpleNamespace(TIMESTAMP="timestamp"),"successful_read_time":module.successful_read_time}
    exec(compile(ast.Module(body=[node],type_ignores=[]),"sensor","exec"),scope)
    coordinator=SimpleNamespace(_homebase_rosters={"hub":{"people":[{"name":"Private"}],"updated_at":"2026-01-01T00:00:00Z","connector":{"transport":"native","mode":"auto"},"last_attempt_status":"unavailable"}})
    sensor=scope["EufySecurityEvidenceReadSensor"](coordinator,SimpleNamespace(serial_no="hub"),"route","Route")
    assert sensor.native_value=="native"
    assert sensor.extra_state_attributes["last_attempt_status"]=="unavailable"
    assert "Private" not in str(sensor.extra_state_attributes)
    sensor.key="updated_at"
    assert sensor.native_value==datetime(2026,1,1,tzinfo=timezone.utc)
