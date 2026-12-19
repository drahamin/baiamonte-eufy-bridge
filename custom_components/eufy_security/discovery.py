"""Add late-discovered products without replacing active entities or opening media."""
from __future__ import annotations

import logging

from homeassistant.helpers import entity_registry as er

from .const import DOMAIN


CAMERA_TELEMETRY_FIELDS = frozenset({
    "battery",
    "batteryLow",
    "batteryTemperature",
    "chargingStatus",
    "lastChargingDays",
    "connected",
    "status",
    "wifiRssi",
    "wifiSignalLevel",
    "detectionStatisticsWorkingDays",
    "detectionStatisticsDetectedEvents",
    "detectionStatisticsRecordedEvents",
})

_LOGGER = logging.getLogger(__name__)


def async_enable_camera_telemetry(hass, config_entry):
    """Enable supported telemetry previously disabled by the integration."""
    registry = er.async_get(hass)
    entries = er.async_entries_for_config_entry(registry, config_entry.entry_id)
    cameras = {
        entry.device_id for entry in entries
        if entry.platform == DOMAIN and entry.device_id is not None
        and entry.entity_id.startswith("camera.") and entry.disabled_by is None
    }
    for entry in entries:
        if (
            entry.platform == DOMAIN and entry.device_id in cameras
            and entry.entity_id.startswith(("sensor.", "binary_sensor."))
            and entry.disabled_by is er.RegistryEntryDisabler.INTEGRATION
            and entry.unique_id.rsplit("_", 1)[-1] in CAMERA_TELEMETRY_FIELDS
        ):
            registry.async_update_entity(entry.entity_id, disabled_by=None)


def setup_inventory_platform(config_entry, coordinator, async_add_entities, build):
    """Use the same platform factory at startup and for newly discovered products."""
    seen = set()

    def add(devices, stations):
        entities = []
        for entity in build(devices, stations):
            key = entity.unique_id
            if key in seen:
                continue
            seen.add(key)
            entities.append(entity)
        if entities:
            async_add_entities(entities)

    add(coordinator.devices, coordinator.stations)
    config_entry.async_on_unload(coordinator._api.add_inventory_listener(add))
