from __future__ import annotations

from .discovery import setup_inventory_platform

import logging
from datetime import datetime

from homeassistant.components.image import ImageEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import COORDINATOR, DOMAIN
from .coordinator import EufySecurityDataUpdateCoordinator
from .entity import EufySecurityEntity
from .eufy_security_api.metadata import Metadata
from .snapshot import enhance_dashboard_snapshot, product_snapshot_bytes

_LOGGER: logging.Logger = logging.getLogger(__package__)


async def async_setup_entry(
    hass: HomeAssistant,
    config_entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Setup camera entities."""
    coordinator: EufySecurityDataUpdateCoordinator = hass.data[DOMAIN][COORDINATOR]
    def build(devices, stations):
        product_properties = []
        for product in devices.values():
            if product.supports_saved_image:
                product_properties.append(
                    Metadata.parse(product, {"name": "camera", "label": "Camera"})
                )

        entities = [
            EufySecurityImage(coordinator, metadata) for metadata in product_properties
        ]
        return entities

    setup_inventory_platform(config_entry, coordinator, async_add_entities, build)


class EufySecurityImage(ImageEntity, EufySecurityEntity):
    """Base image entity for integration"""

    def __init__(
        self, coordinator: EufySecurityDataUpdateCoordinator, metadata: Metadata
    ) -> None:
        ImageEntity.__init__(self, coordinator.hass)
        EufySecurityEntity.__init__(self, coordinator, metadata)
        self._attr_name = f"{self.product.name} Event Image"

        # camera image
        self._last_image = product_snapshot_bytes(self.product)

    @property
    def image_last_updated(self) -> datetime | None:
        """The time when the image was last updated."""
        return self.product.image_last_updated

    async def async_image(self) -> bytes | None:
        """Return the same canonical cached bytes as the camera entity."""
        snapshot = product_snapshot_bytes(self.product, self._last_image)
        if snapshot is not None:
            self._last_image = snapshot
        if self._last_image is None:
            return None
        return await self.hass.async_add_executor_job(
            enhance_dashboard_snapshot, self._last_image
        )

    @callback
    def _handle_coordinator_update(self) -> None:
        """Retain the same verified frame used by the camera entity."""
        snapshot = product_snapshot_bytes(self.product, self._last_image)
        if snapshot is not None:
            self._last_image = snapshot
        super()._handle_coordinator_update()

    @property
    def extra_state_attributes(self):
        """Advertise cached evidence without exposing its source URL or device ID."""
        attributes = {
            **EufySecurityEntity.extra_state_attributes.fget(self),
            "event_image_available": self._last_image is not None,
            "snapshot_available": self._last_image is not None,
            "snapshot_updated_at": (
                self.product.image_last_updated.isoformat()
                if self.product.image_last_updated
                else None
            ),
            "snapshot_source": self.product.snapshot_source,
            "connected": bool(self.product.properties.get("connected", True)),
        }
        if clip_id := getattr(self.product, "saved_clip_id", None):
            attributes["latest_saved_clip_url"] = f"/api/baiamonte_eufy/guest_recordings/{clip_id}"
        return attributes
