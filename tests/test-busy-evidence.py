"""Expected busy/unreachable media outcomes stay explicit and authenticated."""
from __future__ import annotations
import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
import pytest
ROOT=Path(__file__).parents[1]
class Failed(Exception):
    def __init__(self,code):self.error_code=code;super().__init__("private transport payload")
class Disconnected(Exception):pass
class HTTPError(Exception):
    status=0
    def __init__(self,*,text="",headers=None):self.text=text;self.headers=headers or {};super().__init__(text)
web=SimpleNamespace(**{name:type(name,(HTTPError,),{"status":status}) for name,status in [("HTTPConflict",409),("HTTPServiceUnavailable",503),("HTTPBadRequest",400),("HTTPBadGateway",502),("HTTPNotFound",404)]},Request=object,Response=object)
tree=ast.parse((ROOT/"custom_components/eufy_security/http.py").read_text())
nodes=[n for n in tree.body if isinstance(n,(ast.FunctionDef,ast.ClassDef)) and (getattr(n,"name","")=="bridge_media_error" or getattr(n,"name","") in {"EvidenceThumbnailView","EvidenceAIImageView","EvidenceRecognitionImageView","EvidenceVideoView"})]
ns=dict(web=web,FailedCommandException=Failed,WebSocketConnectionException=Disconnected,HomeAssistantView=object,HomeAssistant=object,KEY_HASS="hass",asyncio=asyncio,aiohttp=SimpleNamespace(ClientError=OSError))
exec(compile(ast.fix_missing_locations(ast.Module(body=[ast.ImportFrom(module="__future__",names=[ast.alias(name="annotations")],level=0),*nodes],type_ignores=[])),"media-errors","exec"),ns)
@pytest.mark.parametrize("kind,method",[("EvidenceThumbnailView","evidence_thumbnail"),("EvidenceAIImageView","evidence_ai_image"),("EvidenceRecognitionImageView","evidence_recognition_image"),("EvidenceVideoView","evidence_video")])
@pytest.mark.parametrize("error,status",[(Failed("station_busy"),409),(Disconnected(),503),(Failed("device_not_supported"),400)])
def test_media_views_return_typed_failures_without_exposing_transport_payloads(kind,method,error,status):
    view=ns[kind](lambda hass:SimpleNamespace(**{method:AsyncMock(side_effect=error)}))
    request=SimpleNamespace(app={"hass":object()})
    args=(request,"opaque-event","0") if kind=="EvidenceAIImageView" else (request,"opaque-event")
    with pytest.raises(HTTPError) as result:asyncio.run(view.get(*args))
    assert result.value.status==status
    assert "private" not in result.value.text
    assert view.requires_auth is True
    if status==409:assert result.value.headers["Retry-After"]=="5"

def test_other_bridge_failures_remain_visible_as_bad_gateway():
    result=ns["bridge_media_error"](Failed("unexpected_command_failure"))
    assert result.status==502


def test_busy_record_read_retains_roster_time_and_differs_from_real_transport_failure():
    from datetime import datetime,timezone,timedelta
    from unittest.mock import Mock
    node=next(n for n in ast.walk(ast.parse((ROOT/"custom_components/eufy_security/coordinator.py").read_text())) if isinstance(n,ast.AsyncFunctionDef) and n.name=="search_evidence")
    logger=SimpleNamespace(warning=Mock())
    scope=dict(datetime=datetime,timezone=timezone,timedelta=timedelta,asyncio=asyncio,WebSocketConnectionException=Disconnected,FailedCommandException=Failed,_LOGGER=logger)
    exec(compile(ast.Module(body=[node],type_ignores=[]),"search","exec"),scope)
    async def exercise():
        stamp="2026-01-01T00:00:00Z"
        cached={"people":[{"name":"Synthetic Person"}],"status":"loaded","updated_at":stamp,"roster_updated_at":stamp}
        station=SimpleNamespace(serial_no="synthetic",model="T9000",commands=["database_query_aic_events"],database_query_aic_events=AsyncMock(side_effect=Failed("station_busy")),notify_state_update=lambda:None)
        coordinator=SimpleNamespace(available=True,stations={"synthetic":station},devices={},_pro_evidence_lock=asyncio.Lock(),_homebase_rosters={"synthetic":cached})
        result=await scope["search_evidence"](coordinator,source="local",homebase_only=True)
        assert "busy" in result["warnings"][0] and cached["last_attempt_status"]=="busy"
        assert cached["updated_at"]==cached["roster_updated_at"]==stamp
        assert cached["people"][0]["name"]=="Synthetic Person"
        logger.warning.assert_not_called();station.database_query_aic_events.assert_awaited_once()
        station.database_query_aic_events.side_effect=Failed("station_connection_timeout")
        await scope["search_evidence"](coordinator,source="local",homebase_only=True)
        assert cached["last_attempt_status"]=="unavailable"
        logger.warning.assert_called_once()
    asyncio.run(exercise())
