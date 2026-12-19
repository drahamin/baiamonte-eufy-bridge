"""Exercise partial discovery, retries, identity preservation and platform subscription."""
import ast
import asyncio
from enum import Enum
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).parents[1]
API = ROOT / "custom_components/eufy_security/eufy_security_api/api_client.py"

class ProductType(Enum):
    station = "station"
    device = "device"


def method(name):
    tree = ast.parse(API.read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name)
    ns = dict(asyncio=asyncio, ProductType=ProductType, WebSocketConnectionException=ConnectionError,
              FailedCommandException=ValueError, OutgoingMessage=lambda x:x,
              OutgoingMessageType=SimpleNamespace(get_inventory="inventory"))
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(API), "exec"), ns)
    return ns[name]


def test_recovery_preserves_existing_camera_and_never_removes_absent_products():
    async def run():
        existing = SimpleNamespace(picture=b"saved", active_stream=object())
        calls, added = [], []
        async def request(msg):
            assert msg == "inventory"
            return {"connected": True, "devices": ["late1", "late2", "late3"], "stations": []}
        async def build(kind, sn):
            calls.append(sn)
            return SimpleNamespace(serial_no=sn)
        api = SimpleNamespace(available=True, _inventory_lock=asyncio.Lock(), _devices={"saved": existing},
            _stations={}, _inventory_removed=set(), _inventory_retry_at={}, _inventory_listeners={lambda d,s:added.append(d)},
            inventory_diagnostics=dict(checks=0,added=0,deferred=0,removed=0), _send_message_get_response=request, _build_product=build)
        reconcile = method("reconcile_inventory")
        await reconcile(api)
        assert calls == ["late1", "late2"]
        assert api._devices["saved"] is existing and existing.picture == b"saved"
        assert len(added[0]) == 2
        await reconcile(api)
        assert calls == ["late1", "late2", "late3"]
        await reconcile(api)
        assert len(calls) == 3
    asyncio.run(run())


def test_failed_product_backs_off_without_blocking_next_product_and_removed_is_not_revived():
    async def run():
        calls = []
        async def request(_):
            return {"connected": True, "devices": ["bad", "good", "removed"], "stations": []}
        async def build(kind, sn):
            calls.append(sn)
            if sn == "bad": raise ConnectionError()
            return SimpleNamespace(serial_no=sn)
        api = SimpleNamespace(available=True, _inventory_lock=asyncio.Lock(), _devices={}, _stations={},
            _inventory_removed={("device", "removed")}, _inventory_retry_at={}, _inventory_listeners=set(),
            inventory_diagnostics=dict(checks=0,added=0,deferred=0,removed=0), _send_message_get_response=request, _build_product=build)
        reconcile = method("reconcile_inventory")
        await reconcile(api)
        await reconcile(api)
        assert calls == ["bad", "good"]
        assert set(api._devices) == {"good"}
        assert api.inventory_diagnostics["deferred"] == 1
    asyncio.run(run())


def test_recovery_is_single_flight_and_skips_disconnected_driver():
    async def run():
        calls = []
        async def request(_):
            calls.append(1)
            return {"connected": False, "devices": ["must-not-add"]}
        api = SimpleNamespace(available=True, _inventory_lock=asyncio.Lock(), _send_message_get_response=request)
        reconcile = method("reconcile_inventory")
        await api._inventory_lock.acquire()
        await reconcile(api)
        api._inventory_lock.release()
        assert calls == []
        await reconcile(api)
        assert calls == [1]
    asyncio.run(run())


def discovery_namespace(**namespace):
    path = ROOT / "custom_components/eufy_security/discovery.py"
    tree = ast.parse(path.read_text())
    tree.body = [node for node in tree.body if not isinstance(node, ast.ImportFrom)
                 or node.module == "__future__"]
    exec(compile(tree, str(path), "exec"), namespace)
    return namespace


def test_enable_camera_telemetry_respects_user_and_device_settings():
    disabled_by_integration = object()
    disabled_by_user = object()
    updated = []

    def entry(entity_id, device_id, field, disabled=None, platform="eufy_security"):
        return SimpleNamespace(entity_id=entity_id, unique_id="device_" + field,
                               device_id=device_id, disabled_by=disabled, platform=platform)

    entries = [
        entry("camera.gate", "gate", "camera"),
        entry("camera.retired", "retired", "camera", disabled_by_user),
        entry("sensor.gate_battery", "gate", "battery", disabled_by_integration),
        entry("sensor.gate_recorded", "gate", "detectionStatisticsRecordedEvents", disabled_by_integration),
        entry("binary_sensor.gate_connection", "gate", "connected", disabled_by_integration),
        entry("switch.gate_notifications", "gate", "status", disabled_by_integration),
        entry("sensor.gate_wifi", "gate", "wifiRssi", disabled_by_user),
        entry("sensor.retired_battery", "retired", "battery", disabled_by_integration),
        entry("sensor.station_battery", "station", "battery", disabled_by_integration),
        entry("sensor.gate_debug", "gate", "debug", disabled_by_integration),
        entry("sensor.foreign_battery", "gate", "battery", disabled_by_integration, "other"),
    ]
    registry = SimpleNamespace(async_update_entity=lambda entity_id, **kwargs: updated.append((entity_id, kwargs)))
    er = SimpleNamespace(async_get=lambda hass: registry, async_entries_for_config_entry=lambda *_: entries,
                         RegistryEntryDisabler=SimpleNamespace(INTEGRATION=disabled_by_integration))
    enable = discovery_namespace(er=er, DOMAIN="eufy_security")["async_enable_camera_telemetry"]
    enable(object(), SimpleNamespace(entry_id="estate"))
    assert updated == [
        ("sensor.gate_battery", {"disabled_by": None}),
        ("sensor.gate_recorded", {"disabled_by": None}),
        ("binary_sensor.gate_connection", {"disabled_by": None}),
    ]


def test_platform_adds_late_camera_once_and_unsubscribes():
    ns = discovery_namespace()
    listeners, unsubs, added = [], [], []
    def subscribe(fn):
        listeners.append(fn)
        return lambda:listeners.remove(fn)
    coordinator = SimpleNamespace(devices={"old": 1}, stations={}, _api=SimpleNamespace(add_inventory_listener=subscribe))
    entry = SimpleNamespace(async_on_unload=unsubs.append)
    def build(devices, stations):
        return [SimpleNamespace(unique_id=key) for key in [*devices, *stations]]
    ns["setup_inventory_platform"](entry, coordinator, lambda rows:added.extend(rows), build)
    listeners[0]({"new": 2}, {})
    listeners[0]({"new": 2}, {})
    assert [e.unique_id for e in added] == ["old", "new"]
    unsubs[0]()
    assert listeners == []


def test_diagnostic_response_is_additive_and_rejects_unrecognized_reasons():
    async def run():
        notifications = []
        station = SimpleNamespace(connection_reason=None, connection_updated_at=None,
                                  notify_state_update=lambda:notifications.append(1))
        async def request(_):
            return {"connected": True, "devices": [], "stations": ["hub"],
                    "connections": {"hub": {"reason": "idle-sleep", "updatedAt": "2026-12-06T12:00:00Z"}}}
        api = SimpleNamespace(available=True, _inventory_lock=asyncio.Lock(), _devices={}, _stations={"hub":station},
            _inventory_removed=set(), _inventory_retry_at={}, _inventory_listeners=set(),
            inventory_diagnostics=dict(checks=0,added=0,deferred=0,removed=0), _send_message_get_response=request)
        reconcile = method("reconcile_inventory")
        await reconcile(api)
        await reconcile(api)
        assert station.connection_reason == "idle-sleep" and notifications == [1]
    asyncio.run(run())


def test_explicitly_retired_camera_cannot_start_snapshot_capture_even_when_forced():
    tree = ast.parse((ROOT/"custom_components/eufy_security/camera.py").read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "async_refresh_stale_snapshot")
    ns = {}
    exec(compile(ast.Module(body=[node], type_ignores=[]), "camera", "exec"), ns)
    camera = SimpleNamespace(product=SimpleNamespace(retired=True))
    assert asyncio.run(ns["async_refresh_stale_snapshot"](camera, force=True)) is False


def test_guest_saved_picture_has_provider_time_and_ignores_old_or_undated_updates():
    from datetime import datetime, timezone

    source = API.with_name("product.py")
    guest_class = next(node for node in ast.parse(source.read_text()).body
                       if isinstance(node, ast.ClassDef) and node.name == "GuestCamera")

    class Device:
        def __init__(self, api, serial, properties, metadata, commands):
            self.properties = properties

    class PictureField(Enum):
        NAME = "name"
        VALUE = "value"
        PICTURE = "picture"

    def dated_picture(value, now):
        assert now.tzinfo == timezone.utc
        return value.get("verified") if isinstance(value, dict) else None

    ns = dict(Device=Device, MessageField=PictureField, datetime=datetime,
              timezone=timezone, dated_picture_evidence=dated_picture,
              Any=object, Event=object)
    exec(compile(ast.Module(body=[guest_class], type_ignores=[]), str(source), "exec"), ns)
    initial = datetime(2026, 1, 1, tzinfo=timezone.utc)
    newer = datetime(2026, 1, 2, tzinfo=timezone.utc)
    guest = ns["GuestCamera"](None, "guest", {
        "guestSavedImage": True,
        "picture": {"verified": (b"initial", initial, "cloud_cover")},
    }, {}, [])

    async def update(picture):
        await guest._handle_property_changed(SimpleNamespace(data={"name": "picture", "value": picture}))

    assert guest.picture_bytes == b"initial"
    asyncio.run(update({"verified": (b"newer", newer, "cloud_cover")}))
    asyncio.run(update({"verified": (b"older", initial, "cloud_cover")}))
    asyncio.run(update({"data": b"undated"}))
    assert (guest.picture_bytes, guest.image_last_updated, guest.snapshot_source) == (
        b"newer", newer, "cloud_cover",
    )
    assert "picture" not in guest.properties
