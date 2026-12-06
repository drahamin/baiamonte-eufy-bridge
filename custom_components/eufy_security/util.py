"""Util functions for integration"""

import logging

from .const import (
    CAPABILITY_PROPERTY_PATTERN,
    DOMAIN,
    NAME,
    MetadataFilter,
    PropertyToEntityDescription,
)

_LOGGER: logging.Logger = logging.getLogger(__package__)

_MODEL_UNSUPPORTED_PROPERTIES = {
    "T81A0": {"speakerVolume", "lightSettingsBrightnessManual"},
    # Solo-camera native detection enum supports Human and All Other Motion only.
    "T8134": {
        "motionDetectionTypeHumanRecognition",
        "motionDetectionTypePet",
        "motionDetectionTypeVehicle",
    },
}


def _property_supported_for_product(product, property_name: str) -> bool:
    """Reject generic metadata fields contradicted by a model's native enum."""
    model = str(product.model or "")
    return not any(
        model.startswith(prefix) and property_name in unsupported
        for prefix, unsupported in _MODEL_UNSUPPORTED_PROPERTIES.items()
    )


def get_properties_by_filter(metadata: dict, filtering: MetadataFilter) -> dict:
    """Filter properties based on attributes for presentation"""
    result = {}
    for name, value in metadata.items():
        if (
            name not in PropertyToEntityDescription.__members__
            and CAPABILITY_PROPERTY_PATTERN.search(name) is None
        ):
            continue
        if value.readable is not filtering.readable:
            continue
        if value.writeable is not filtering.writeable:
            continue
        if value.type in filtering.types:
            to_add = False

            if filtering.any_fields is None and filtering.no_fields is None:
                to_add = True
            else:
                if filtering.any_fields is not None:
                    for field in filtering.any_fields:
                        if value.__dict__.get(field, None) is not None:
                            to_add = True
                            break

                if filtering.no_fields is not None:
                    count_no_fields = len(filtering.no_fields)
                    for field in filtering.no_fields:
                        if value.__dict__.get(field, None) is not None:
                            count_no_fields = -1
                            break
                        else:
                            count_no_fields = count_no_fields - 1
                    if count_no_fields == 0:
                        to_add = True
            if to_add is True:
                result[name] = value
    return result


def get_product_properties_by_filter(lists: [], filtering: MetadataFilter):
    """Get product properties entitites list by filter"""
    product_properties = []
    for products in lists:
        for product in products:
            metadatas = get_properties_by_filter(product.metadata, filtering)
            for name, value in metadatas.items():
                if value.writeable and not _property_supported_for_product(product, name):
                    continue
                product_properties.append(value)
    return product_properties


def get_device_info(product):
    """generate device info dict"""
    return {
        "identifiers": {(DOMAIN, product.serial_no)},
        "name": product.name,
        "model": product.model,
        "sw_version": product.software_version,
        "manufacturer": NAME,
    }
