"""Add late-discovered products without replacing active entities or opening media."""
from __future__ import annotations

import logging

_LOGGER = logging.getLogger(__name__)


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
