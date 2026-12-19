"""Exercise the HomeBase query boundary without a running Home Assistant."""
import ast
import asyncio
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

ROOT = Path(__file__).parents[1]
INTEGRATION = ROOT / "custom_components/eufy_security"


def load(path, name, namespace):
    source = ast.parse(path.read_text())
    node = next(item for item in ast.walk(source) if getattr(item, "name", None) == name)
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(path), "exec"), namespace)
    return namespace[name]


class Guest:
    pass


class ConnectionFailure(Exception):
    pass


class CommandFailure(Exception):
    pass


class Unauthorized(Exception):
    pass


Rejection = load(INTEGRATION / "eufy_security_api/exceptions.py", "HomeBaseQueryRejected", {})
namespace = dict(
    asyncio=asyncio, date=date, datetime=datetime, timedelta=timedelta, timezone=timezone,
    GuestCamera=Guest, HomeBaseQueryRejected=Rejection, WebSocketConnectionException=ConnectionFailure,
    DriverNotConnectedException=ConnectionFailure, FailedCommandException=CommandFailure,
    join_aic_event_data=lambda result: result["records"],
)
station_query = load(INTEGRATION / "coordinator.py", "homebase_query", namespace)
cloud_query = load(INTEGRATION / "coordinator.py", "homebase_cloud_query", namespace)


def fixture():
    s380 = SimpleNamespace(
        model="T8030", database_query_local=AsyncMock(), database_query_by_date=AsyncMock(),
        database_query_aic_events=AsyncMock(), software_version="3.8.9.4",
        properties={"connected": True, "storageInfoEmmc": {"path": "private"}},
    )
    pro = SimpleNamespace(model="T9000", database_query_local=AsyncMock(), database_query_aic_events=AsyncMock())
    standalone = SimpleNamespace(model="T8160", database_query_local=AsyncMock())
    guest = Guest()
    guest.serial_no = "guest"
    guest.properties = {"stationSerialNumber": "s380"}
    guest.is_camera = True

    return SimpleNamespace(
        available=True, stations={"s380": s380, "pro": pro, "standalone": standalone},
        devices={
            "east": SimpleNamespace(serial_no="east", properties={"stationSerialNumber": "s380"}, is_camera=True),
            "west": SimpleNamespace(serial_no="west", properties={"stationSerialNumber": "pro"}, is_camera=True),
            "guest": guest,
        },
        _homebase_queries=set(), _pro_evidence_lock=asyncio.Lock(),
        _api=SimpleNamespace(get_storage_info=AsyncMock(), homebase_cloud_query=AsyncMock(return_value={"status": "ok"})),
    )


@pytest.mark.parametrize("handler", ["handle_homebase_query", "handle_homebase_cloud_query", "handle_send_message"])
def test_station_queries_require_admin_even_on_the_advanced_message_service(handler):
    state = fixture()
    auth = AsyncMock(side_effect=Unauthorized)
    wrapper = load(INTEGRATION / "__init__.py", handler, {
        "ServiceCall": object, "_require_admin": auth, "hass": object(), "_coordinator": lambda hass: state,
    })
    call = SimpleNamespace(data={"message": {"command": "driver.query_homebase_cloud"}})
    with pytest.raises(Unauthorized):
        asyncio.run(wrapper(call))
    auth.assert_awaited_once()
    state._api.homebase_cloud_query.assert_not_awaited()


def test_s380_recording_date_query_filters_exact_station_and_passes_runtime_inputs():
    state = fixture()
    s380 = state.stations["s380"]
    s380.database_query_by_date.return_value = [
        {"device_sn": "east", "station_sn": "s380", "storage_path": "private"},
        {"device_sn": "west", "station_sn": "pro"},
        {"device_sn": "east", "station_sn": "pro"},
    ]
    result = asyncio.run(station_query(
        state, station_serial="s380", query="s380_recording_dates", start_date=date(2026, 12, 10),
        end_date=date(2026, 12, 12), camera_serial="east", event_type=1, detection_type=2, storage_type=1,
    ))
    s380.database_query_by_date.assert_awaited_once_with(["east"], "20261210", "20261212", 1, 2, 1)
    assert result["records_received"] == 3
    assert result["records_attributed_to_requested_cameras"] == 1
    assert "private" not in str(result)
    state.stations["pro"].database_query_aic_events.assert_not_awaited()


def test_pro_recording_read_uses_only_aic_with_requested_date_and_limit():
    state = fixture()
    pro = state.stations["pro"]
    pro.database_query_aic_events.return_value = {"records": [{"device_sn": "west"}]}
    result = asyncio.run(station_query(
        state, station_serial="pro", query="pro_recordings", start_date=date(2026, 12, 10), max_results=27,
    ))
    pro.database_query_aic_events.assert_awaited_once_with(
        "2026-12-10T00:00:00+00:00", "2026-12-11T00:00:00+00:00", 27,
    )
    pro.database_query_local.assert_not_awaited()
    assert result["records_attributed_to_requested_cameras"] == 1


@pytest.mark.parametrize(
    "station,query,camera",
    [("standalone", "s380_recordings", None), ("s380", "reboot", None),
     ("pro", "s380_storage", None), ("s380", "s380_recordings", "west"),
     ("s380", "s380_recordings", "guest")],
)
def test_unknown_mutating_wrong_model_and_out_of_scope_targets_are_rejected(station, query, camera):
    state = fixture()
    with pytest.raises(ValueError):
        asyncio.run(station_query(state, station_serial=station, query=query,
                                  camera_serial=camera, start_date=date(2026, 12, 10)))
    state._api.get_storage_info.assert_not_awaited()
    state.stations["s380"].database_query_local.assert_not_awaited()
    state.stations["pro"].database_query_aic_events.assert_not_awaited()


def test_status_is_cached_and_storage_dispatches_only_to_s380():
    state = fixture()
    result = asyncio.run(station_query(state, station_serial="s380", query="station_status"))
    assert result["firmware"] == "3.8.9.4" and result["emmc_info_present"]
    assert "private" not in str(result)
    state._api.get_storage_info.assert_not_awaited()
    assert asyncio.run(station_query(state, station_serial="s380", query="s380_storage"))["status"] == "requested"
    state._api.get_storage_info.assert_awaited_once_with("s380")


def test_reports_station_code_and_releases_lock_for_next_attempt():
    state = fixture()
    local = state.stations["s380"].database_query_local
    local.side_effect = Rejection(-104, "private vendor text")
    result = asyncio.run(station_query(state, station_serial="s380", query="s380_recordings", start_date=date(2026, 12, 10)))
    assert result["status"] == "station_rejected" and result["return_code"] == -104
    assert "private" not in str(result)
    assert not state._homebase_queries


def test_cloud_controls_keep_station_target_and_profile_separate():
    state = fixture()
    asyncio.run(cloud_query(state, profile="primary", query="hub_inventory", station_serial="s380"))
    state._api.homebase_cloud_query.assert_awaited_once_with(
        {"profile": "primary", "query": "hub_inventory", "stationSerial": "s380"},
    )
    state._api.homebase_cloud_query.reset_mock()
    with pytest.raises(ValueError):
        asyncio.run(cloud_query(state, profile="guest", query="hub_inventory", station_serial="s380"))
    state._api.homebase_cloud_query.assert_not_awaited()
    asyncio.run(cloud_query(state, profile="guest", query="device_descriptor", category="eufy_home", expected_name="Test Base"))
    state._api.homebase_cloud_query.assert_awaited_once_with(
        {"profile": "guest", "query": "device_descriptor", "category": "eufy_home", "expectedName": "Test Base"},
    )


def test_guest_camera_inventory_uses_the_guest_scope_only():
    state = fixture()
    with pytest.raises(ValueError, match="separate Guest profile"):
        asyncio.run(cloud_query(state, profile="primary", query="guest_camera_inventory", station_serial="s380"))

    asyncio.run(cloud_query(state, profile="guest", query="guest_camera_inventory"))
    state._api.homebase_cloud_query.assert_awaited_once_with(
        {"profile": "guest", "query": "guest_camera_inventory"},
    )
