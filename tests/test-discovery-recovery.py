"""Exercise partial discovery, retries, identity preservation and platform subscription."""
import ast
import asyncio
import re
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


def test_platform_adds_late_camera_once_and_unsubscribes():
    ns = {}
    path = ROOT / "custom_components/eufy_security/discovery.py"
    node = next(node for node in ast.parse(path.read_text()).body
                if isinstance(node, ast.FunctionDef) and node.name == "setup_inventory_platform")
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(path), "exec"), ns)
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
              Any=object, Event=object, re=re,
              snapshot_dimensions=lambda content: (640, 360) if content == b"archive" else (100, 100))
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

    current_clip, older_clip = "a" * 64, "b" * 64
    asyncio.run(update({
        "verified": (b"foreign", newer, "cloud_cover"),
        "savedClipId": current_clip,
    }))
    assert guest.saved_clip_id is None
    asyncio.run(update({
        "verified": (b"archive", newer, "homebase_event"),
        "savedClipId": current_clip,
        "savedClips": [
            {"id": current_clip, "eventTime": int(newer.timestamp() * 1000)},
            {"id": older_clip, "eventTime": int(initial.timestamp() * 1000)},
            {"id": "invalid/id", "eventTime": 10},
        ],
    }))
    assert guest.saved_clip_id == current_clip
    assert guest.saved_clips == {current_clip: newer.isoformat(), older_clip: initial.isoformat()}
    assert guest.picture_bytes == b"archive"


def test_telemetry_reenables_only_integration_disabled_sensors_on_enabled_cameras():
    path = ROOT / "custom_components/eufy_security/discovery.py"
    tree = ast.parse(path.read_text())
    registry = SimpleNamespace(async_update_entity=lambda entity, **kwargs: updated.append((entity, kwargs)))
    disabler = Enum("Disabler", ["INTEGRATION", "USER", "DEVICE"])
    updated = []

    def entry(entity_id, device_id, field="", disabled_by=None, platform="eufy_security"):
        return SimpleNamespace(
            entity_id=entity_id, device_id=device_id, unique_id=f"fixture_device_{field}",
            disabled_by=disabled_by, platform=platform,
        )

    entries = [
        entry("camera.enabled", "cam"),
        entry("camera.disabled", "privacy", disabled_by=disabler.USER),
        entry("sensor.battery", "cam", "battery", disabler.INTEGRATION),
        entry("sensor.rssi", "cam", "wifiRssi", disabler.USER),
        entry("binary_sensor.connected", "cam", "connected", disabler.DEVICE),
        entry("sensor.privacy", "privacy", "battery", disabler.INTEGRATION),
        entry("sensor.station", "station", "battery", disabler.INTEGRATION),
        entry("sensor.foreign", "cam", "battery", disabler.INTEGRATION, platform="other"),
        entry("switch.power", "cam", "battery", disabler.INTEGRATION),
        entry("sensor.unrelated", "cam", "ipAddress", disabler.INTEGRATION),
    ]
    entity_registry = SimpleNamespace(
        async_get=lambda hass: registry,
        async_entries_for_config_entry=lambda registry, entry_id: entries,
        RegistryEntryDisabler=disabler,
    )
    selected = [
        node for node in tree.body
        if (isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "CAMERA_TELEMETRY_FIELDS" for target in node.targets
        )) or (isinstance(node, ast.FunctionDef) and node.name == "async_enable_camera_telemetry")
    ]
    ns = {"er": entity_registry, "DOMAIN": "eufy_security"}
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(path), "exec"), ns)
    ns["async_enable_camera_telemetry"](object(), SimpleNamespace(entry_id="fixture"))
    assert updated == [("sensor.battery", {"disabled_by": None})]
