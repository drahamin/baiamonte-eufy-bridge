"""Expected busy/unreachable media outcomes stay explicit and authenticated."""
from __future__ import annotations
import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
import pytest
ROOT=Path(__file__).parents[1]
class Failed(Exception):
    def __init__(self,code):self.error_code=code;super().__init__("private transport payload")
class Disconnected(Exception):pass
class HTTPError(Exception):
    status=0
    def __init__(self,*,text="",headers=None):self.text=text;self.headers=headers or {};super().__init__(text)
web=SimpleNamespace(**{name:type(name,(HTTPError,),{"status":status}) for name,status in [("HTTPConflict",409),("HTTPServiceUnavailable",503),("HTTPBadRequest",400),("HTTPBadGateway",502),("HTTPNotFound",404)]},Request=object,Response=lambda **kwargs: SimpleNamespace(**kwargs))
tree=ast.parse((ROOT/"custom_components/eufy_security/http.py").read_text())
nodes=[n for n in tree.body if isinstance(n,(ast.FunctionDef,ast.ClassDef)) and (getattr(n,"name","")=="bridge_media_error" or getattr(n,"name","") in {"EvidenceThumbnailView","EvidenceAIImageView","EvidenceRecognitionImageView","EvidenceVideoView"})]
ns=dict(web=web,FailedCommandException=Failed,WebSocketConnectionException=Disconnected,HomeAssistantView=object,HomeAssistant=object,KEY_HASS="hass",asyncio=asyncio,aiohttp=SimpleNamespace(ClientError=OSError))
exec(compile(ast.fix_missing_locations(ast.Module(body=[ast.ImportFrom(module="__future__",names=[ast.alias(name="annotations")],level=0),*nodes],type_ignores=[])),"media-errors","exec"),ns)
@pytest.mark.parametrize("kind,method",[("EvidenceThumbnailView","evidence_thumbnail"),("EvidenceAIImageView","evidence_ai_image"),("EvidenceRecognitionImageView","evidence_recognition_image"),("EvidenceVideoView","evidence_video")])
@pytest.mark.parametrize("error,status",[(Failed("station_busy"),409),(Disconnected(),503),(Failed("device_not_supported"),400)])
def test_media_views_return_typed_failures_without_exposing_transport_payloads(kind,method,error,status):
    view=ns[kind](lambda hass:SimpleNamespace(**{method:AsyncMock(side_effect=error)}))
    request=SimpleNamespace(app={"hass":object()}, query=SimpleNamespace(getall=lambda name, default: default))
    args=(request,"opaque-event","0") if kind=="EvidenceAIImageView" else (request,"opaque-event")
    with pytest.raises(HTTPError) as result:asyncio.run(view.get(*args))
    assert result.value.status==status
    assert "private" not in result.value.text
    assert view.requires_auth is True
    if status==409:assert result.value.headers["Retry-After"]=="5"

@pytest.mark.parametrize("cached", [False, True])
def test_cache_only_recordings_never_admit_a_station_request(cached):
    media = b"bounded previously remuxed clip"
    coordinator = SimpleNamespace(
        cached_evidence_video=Mock(return_value=media) if cached else Mock(side_effect=KeyError),
        evidence_video=AsyncMock(side_effect=AssertionError("cache-only must not start playback")),
    )
    view = ns["EvidenceVideoView"](lambda hass: coordinator)
    request = SimpleNamespace(app={"hass": object()}, query=SimpleNamespace(getall=Mock(return_value=["1"])), headers={})
    if cached:
        response = asyncio.run(view.get(request, "exact-event"))
        assert response.body == media
        assert response.content_type == "video/mp4"
        assert response.headers["Cache-Control"] == "private, no-store"
    else:
        with pytest.raises(HTTPError) as result:
            asyncio.run(view.get(request, "exact-event"))
        assert result.value.status == 404
    assert view.requires_auth is True
    request.query.getall.assert_called_once_with("cache_only", [])
    coordinator.cached_evidence_video.assert_called_once_with("exact-event")
    coordinator.evidence_video.assert_not_awaited()


def test_cached_video_supports_byte_ranges_without_opening_a_station():
    coordinator = SimpleNamespace(
        cached_evidence_video=Mock(return_value=b"012345"),
        evidence_video=AsyncMock(side_effect=AssertionError("cache-only must not start playback")),
    )
    view = ns["EvidenceVideoView"](lambda hass: coordinator)
    request = SimpleNamespace(
        app={"hass": object()}, query=SimpleNamespace(getall=Mock(return_value=["1"])),
        headers={"Range": "bytes=1-3"},
    )
    response = asyncio.run(view.get(request, "exact-event"))
    assert response.status == 206
    assert response.headers["Content-Range"] == "bytes 1-3/6"
    assert response.body == b"123"
    coordinator.evidence_video.assert_not_awaited()


@pytest.mark.parametrize("values", [[""], ["0"], ["yes"], ["1", "1"], ["1", "0"]])
def test_malformed_cache_only_options_cannot_fall_back_to_camera(values):
    coordinator = Mock()
    view = ns["EvidenceVideoView"](coordinator)
    query = SimpleNamespace(getall=Mock(return_value=values))
    with pytest.raises(HTTPError) as result:
        asyncio.run(view.get(SimpleNamespace(query=query), "exact-event"))
    assert result.value.status == 400
    coordinator.assert_not_called()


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
