import { createECDH, createHash } from "crypto";
import type { Ciphers } from "./interfaces";
import md5 from "crypto-js/md5";

import { rootHTTPLogger } from "../logging";
import { encryptAPIData } from "./utils";
import { describeOtaReply, readOtaRecordList } from "./otaDiagnostics";
import { HOMEBASE_PRO_LTE_STATUS_PARAM, ParamType, ResponseErrorCode, StorageType } from "./types";
import { CommandType } from "../p2p/types";
import {
  MEGA_PRESET_KEY,
  SECURITY_PRESET_KEY,
  buildKeyExchange,
  finalizeKeyExchange,
  xSignature,
  generateKeyIdent,
  sharedKeyToAesKey,
  sharedKeySigningKey,
  megaEncryptBody,
  megaDecryptBody,
  type MegaIdentity,
} from "./megaCrypto";
import {
  MegaResult,
  MegaCaptcha,
  MegaCaptchaAnswer,
  MegaUserMqttInfo,
  MegaMqttConnectConfig,
  MegaApiOptions,
  MegaSession,
  MegaHouseInventoryRequest,
  MegaHouseInventorySummary,
  MegaRomVersionRequest,
  MegaProductDataPointRequest,
  MegaDataPointDescriptor,
  MegaProductDataPointCatalog,
  MegaObservedDataPointDescriptor,
  MegaObservedProductCatalog,
  MegaDeviceRelationRequest,
  MegaDeviceParameter,
  MegaDeviceRelation,
  MegaDeviceRelationList,
  MegaDevicePointSwitchRequestItem,
  MegaDevicePointSwitchRequest,
  MegaDevicePointSwitch,
  MegaMqttHeader,
  MegaMqttPayload,
  MegaMqttCommandEnvelope,
} from "./megaInterfaces";

export type {
  MegaResult,
  MegaCaptcha,
  MegaCaptchaAnswer,
  MegaUserMqttInfo,
  MegaMqttConnectConfig,
  MegaApiOptions,
  MegaSession,
  MegaHouseInventoryRequest,
  MegaHouseInventorySummary,
  MegaRomVersionRequest,
  MegaProductDataPointRequest,
  MegaDataPointDescriptor,
  MegaProductDataPointCatalog,
  MegaObservedDataPointDescriptor,
  MegaObservedProductCatalog,
  MegaDeviceRelationRequest,
  MegaDeviceParameter,
  MegaDeviceRelation,
  MegaDeviceRelationList,
  MegaDevicePointSwitchRequestItem,
  MegaDevicePointSwitchRequest,
  MegaDevicePointSwitch,
  MegaMqttHeader,
  MegaMqttPayload,
  MegaMqttCommandEnvelope,
} from "./megaInterfaces";

export { MegaMqttProtocol } from "./megaInterfaces";

/**
 * Eufy "eufy_mega" v6 backend client.
 *
 * Talks to the new per-service `*.eufy.com` microservices (behind APISIX) that the
 * official app 6.0.50+ uses. Each cluster (us-pr, eu-pr, …) requires its own
 * key/exchange handshake → per-cluster {@link MegaIdentity} (keyIdent + sharedKey).
 * Bodies are ECDH-encrypted (`X-Encryption-Info: algo_ecdh`) and every request is
 * signed (`X-Signature`).
 *
 * This is intentionally a SEPARATE class from HTTPApi: the legacy backend still
 * works for not-yet-migrated devices, so we don't want to risk that path.
 *
 * Heavily rate-limited (1 request / ~3s) — the Eufy WAF rate-limits aggressive probing.
 */

/** Per-cluster server static public key (uncompressed hex) for the ECIES bootstrap. */
export const MEGA_SERVER_STATIC_PUBKEY =
  "04ebc77a23c7191f8c97fb2a7676710f64ddadfe5305fa80c8855476b024c6ad3d8c18d4be9d720c5a578167f899e0818d3a19de2e804407034b4a88cfdb7ae995";

/** Login password ECDH server key — same constant the legacy HTTPApi uses. */
const LOGIN_SERVER_PUBLIC_KEY =
  "04c5c00c4f8d1197cc7c3167c52bf7acb054d722f0ef08dcd7e0883236e0d72a3868d9750cb47fa4619248f3d83f0f662671dadc6e2d31c2f41db0161651c7c076";

/**
 * Salted change-detection hash for the persisted session: invalidate the cached mega session when
 * the credentials change. Salted with the stable device id so a leaked persistent file isn't an
 * offline-cracking aid the way a bare md5(user:pass) would be.
 */
export const megaLoginHash = (email: string, password: string, openudid: string): string =>
  createHash("sha256").update(`${openudid}:${email}:${password}`).digest("hex");

type ObservedMegaMetadata = {
  code: string;
  name: string;
  confidence: "verified" | "classified";
  classification: string;
};

/**
 * Additions recovered outside the legacy enum. Every entry remains read-only. "verified" requires
 * either an existing parser or an unambiguous typed payload; broad numeric coincidences are not
 * accepted as evidence.
 */
const observedMegaMetadata = new Map<number, ObservedMegaMetadata>([
  [
    3100,
    {
      code: "BATTERY_POWER_DATA",
      name: "Battery power data",
      confidence: "verified",
      classification: "camera_power",
    },
  ],
  [
    6057,
    {
      code: "OUTDOOR_EVENT_AI_MARK",
      name: "Outdoor event AI mark",
      confidence: "verified",
      classification: "camera_ai",
    },
  ],
  [
    6037,
    {
      code: "INDOOR_SPAN_CRUISE_SCHEDULE",
      name: "Indoor pan/cruise schedule",
      confidence: "verified",
      classification: "camera_ptz_schedule",
    },
  ],
  [
    6082,
    {
      code: "INDOOR_SPOT_BRIGHTNESS",
      name: "Indoor spotlight brightness",
      confidence: "verified",
      classification: "camera_light",
    },
  ],
  [
    6200,
    {
      code: "WIFI_NAME",
      name: "Wi-Fi network name",
      confidence: "verified",
      classification: "network_configuration",
    },
  ],
  [
    6201,
    {
      code: "PRESET_ZONE",
      name: "Preset zone",
      confidence: "verified",
      classification: "camera_ptz",
    },
  ],
  [
    6204,
    {
      code: "DUAL_CAMERA_CALIBRATION_DATA",
      name: "Dual-camera calibration data",
      confidence: "classified",
      classification: "camera_calibration",
    },
  ],
  [
    6205,
    {
      code: "DUAL_CAMERA_VIDEO_TYPE",
      name: "Dual-camera video type",
      confidence: "verified",
      classification: "camera_video",
    },
  ],
  [
    6206,
    {
      code: "CURRENT_NETWORK_TYPE",
      name: "Current network type",
      confidence: "verified",
      classification: "network_diagnostics",
    },
  ],
  [
    6210,
    {
      code: "PRESET_LOCATION",
      name: "Preset location",
      confidence: "verified",
      classification: "camera_ptz",
    },
  ],
  [
    6214,
    {
      code: "DUAL_CAMERA_IGNORE_OBJECT_REGION",
      name: "Dual-camera ignored-object region",
      confidence: "verified",
      classification: "camera_ai",
    },
  ],
  [
    6234,
    {
      code: "SECOND_CAMERA_HOT_ZONE",
      name: "Second-camera hot zone",
      confidence: "verified",
      classification: "camera_ai",
    },
  ],
  [
    6248,
    {
      code: "PRIVACY_ZONES_STATUS",
      name: "Privacy zones status",
      confidence: "verified",
      classification: "camera_privacy",
    },
  ],
  [
    6253,
    {
      code: "MOTION_AT_NIGHT",
      name: "Motion detection at night",
      confidence: "verified",
      classification: "camera_detection",
    },
  ],
  [
    6257,
    {
      code: "PRE_RECORD",
      name: "Pre-recording",
      confidence: "verified",
      classification: "camera_recording",
    },
  ],
  [
    6266,
    {
      code: "OUT_OF_VIEW_ACTIVITY_ZONE",
      name: "Out-of-view activity zone",
      confidence: "verified",
      classification: "camera_ai",
    },
  ],
  [
    6270,
    {
      code: "CAMERA_TIMED_MODE_CONFIGURATION",
      name: "Camera timed-mode configuration",
      confidence: "classified",
      classification: "camera_schedule",
    },
  ],
  [
    6344,
    {
      code: "WALL_LIGHT_TIME_WINDOW",
      name: "Wall-light time window",
      confidence: "classified",
      classification: "wall_light_schedule",
    },
  ],
  [
    6431,
    {
      code: "PTZ_RETURN_CONFIGURATION",
      name: "PTZ return configuration",
      confidence: "classified",
      classification: "camera_ptz",
    },
  ],
  [
    6463,
    {
      code: "CAMERA_TIMEOUT_CONFIGURATION",
      name: "Camera timeout configuration",
      confidence: "classified",
      classification: "camera_configuration",
    },
  ],
  [
    6464,
    {
      code: "CAMERA_MODE_CONFIGURATION",
      name: "Camera mode configuration",
      confidence: "classified",
      classification: "camera_configuration",
    },
  ],
  [
    6467,
    {
      code: "ADAPTIVE_BRIGHTNESS",
      name: "Adaptive brightness",
      confidence: "verified",
      classification: "camera_light",
    },
  ],
  [
    6484,
    {
      code: "SUPPLY_LIGHT_MODE",
      name: "Supply light mode",
      confidence: "verified",
      classification: "camera_light",
    },
  ],
  [
    8005,
    {
      code: "DISPLAY_MODEL_NAME",
      name: "Smart Display model name",
      confidence: "verified",
      classification: "smart_display_identity",
    },
  ],
  [
    8006,
    {
      code: "DISPLAY_MODEL_CODE",
      name: "Smart Display model code",
      confidence: "verified",
      classification: "smart_display_identity",
    },
  ],
  [
    9208,
    {
      code: "IMAGE_HDR",
      name: "Image HDR",
      confidence: "verified",
      classification: "camera_image",
    },
  ],
  [
    9209,
    {
      code: "IMAGE_TUNING",
      name: "Image tuning",
      confidence: "verified",
      classification: "camera_image",
    },
  ],
  [
    60001,
    {
      code: "WIFI_PASSWORD_FIELD",
      name: "Wi-Fi credential field",
      confidence: "verified",
      classification: "sensitive_network_credential",
    },
  ],
  [
    60009,
    {
      code: "MULTI_ROUTE_CONNECT",
      name: "Multi-route connection",
      confidence: "verified",
      classification: "network_configuration",
    },
  ],
  [
    60011,
    {
      code: "DEVICE_MULTI_SWITCH_EXTENDED",
      name: "Extended device multi-switch",
      confidence: "verified",
      classification: "device_configuration",
    },
  ],
  [
    HOMEBASE_PRO_LTE_STATUS_PARAM,
    {
      code: "HOMEBASE_PRO_LTE_DIAGNOSTICS",
      name: "HomeBase Pro LTE diagnostics",
      confidence: "verified",
      classification: "homebase_pro_cellular",
    },
  ],
  [
    6226,
    {
      code: "HOMEBASE_PRO_CELLULAR_MODEM_FIRMWARE",
      name: "HomeBase Pro cellular modem firmware",
      confidence: "verified",
      classification: "homebase_pro_cellular",
    },
  ],
  [
    61400,
    {
      code: "HOMEBASE_PRO_SIM_SLOT_1_STATUS",
      name: "HomeBase Pro SIM slot 1 status",
      confidence: "verified",
      classification: "homebase_pro_cellular",
    },
  ],
  [
    61401,
    {
      code: "HOMEBASE_PRO_SIM_SLOT_2_STATUS",
      name: "HomeBase Pro SIM slot 2 status",
      confidence: "verified",
      classification: "homebase_pro_cellular",
    },
  ],
  [
    7013,
    {
      code: "CAMERA_AUXILIARY_FIRMWARE_VERSION",
      name: "Camera auxiliary firmware version",
      confidence: "classified",
      classification: "camera_firmware",
    },
  ],
  [
    6445,
    {
      code: "DEVICE_POWER_SOURCE_MODE",
      name: "Device power source mode",
      confidence: "verified",
      classification: "device_power",
    },
  ],
]);

// These app-named fields are product-independent (or occupy a dedicated product family's ID
// range) and can be applied outside T9000. The remaining exact entries above are deliberately
// HomeBase Professional scoped, except for the two older global fields retained below.
const portableObservedMegaMetadataIds = new Set([
  3100, 6037, 6057, 6082, 6200, 6201, 6204, 6205, 6206, 6210, 6214, 6234, 6248, 6253, 6257, 6266,
  6467, 6484, 8005, 8006, 9208, 60001, 60009, 60011,
]);

const crossProductPlatformIds = new Set([1418, 1419, 1420, 1509, 1510, 1511, 1512, 1513]);
const commonCameraPlatformIds = new Set([1067, 1154, 1197, 1198, 1299, 1309, 3103]);
const stationPlatformIds = new Set([1062, 1155, 1284, 1285, 1296, 6287]);
const deviceTelemetryIds = new Set([6252, 6254, 6458, 6482]);
const homeBaseProPlatformIds = new Set([1299, 1313, 1314, 1315, 1663]);
const wiredCameraSettingIds = new Set([1416, 6036, 6037, 6082, 6084, 6110, 6111, 6112, 6113, 6114]);
const megaCapabilityIds = new Set([9201, 9202, 9207, 9210, 9235, 9236, 9237, 9238, 9257, 9258, 9273]);
const homeBaseProCellularReservedIds = new Set([5006, 5007, 5008, 5009, 5010, 5011, 5012, 6224, 6225]);

// These blocks are not named by the legacy protocol and Eufy's Mega catalog service currently
// returns an empty list for the observed products. Repetition across models and value shape are
// sufficient to classify their owning subsystem, but not to claim a user-facing semantic name.
const observedCameraPlatformIds = new Set([1416, 1423, 6285, 6456, 6481]);
const observedCameraConfigurationIds = new Set([6461, 6469, 6474]);
const wallLightCameraPlatformIds = new Set([
  6305, 6331, 6336, 6339, 6343, 6348, 6350, 6351, 6352, 6360, 6365, 6371, 6377,
]);
const wiredCameraPlatformModels = new Set(["T8400", "T8441", "T8442"]);
const smartDisplayPlatformIds = new Map<number, Pick<ObservedMegaMetadata, "classification" | "name">>([
  [8002, { name: "Smart Display platform field 8002", classification: "smart_display_platform" }],
  [8003, { name: "Smart Display software component version", classification: "smart_display_firmware" }],
  [8004, { name: "Smart Display configuration payload", classification: "smart_display_configuration" }],
]);

const classifyObservedMegaParameter = (type: number, productCode?: string): ObservedMegaMetadata | undefined => {
  const exact = observedMegaMetadata.get(type);
  const productScopedExact =
    (productCode === "T817L" && [6270, 6463, 6464, 9209].includes(type)) ||
    (productCode === "T84A1" && type === 6344) ||
    (productCode === "T86P2" && type === 6431);
  if (
    exact &&
    (portableObservedMegaMetadataIds.has(type) || productScopedExact || type === 7013 || type === 6445 || productCode === "T9000")
  )
    return exact;
  if (crossProductPlatformIds.has(type))
    return {
      code: `MEGA_CROSS_PRODUCT_PLATFORM_${type}`,
      name: `Mega cross-product platform field ${type}`,
      confidence: "classified",
      classification: "cross_product_platform",
    };
  if (megaCapabilityIds.has(type))
    return {
      code: `MEGA_CAPABILITY_${type}`,
      name: `Mega capability field ${type}`,
      confidence: "classified",
      classification: "mega_capability",
    };
  if (productCode !== "T9000" && observedCameraPlatformIds.has(type))
    return {
      code: `CAMERA_OBSERVED_PLATFORM_${type}`,
      name: `Camera observed platform field ${type}`,
      confidence: "classified",
      classification: "camera_platform",
    };
  if (productCode !== "T9000" && observedCameraConfigurationIds.has(type))
    return {
      code: `CAMERA_OBSERVED_CONFIGURATION_${type}`,
      name: `Camera observed configuration field ${type}`,
      confidence: "classified",
      classification: "camera_configuration",
    };
  if (productCode === "T84A1" && wallLightCameraPlatformIds.has(type))
    return {
      code: `WALL_LIGHT_CAMERA_PLATFORM_${type}`,
      name: `Wall-light camera platform field ${type}`,
      confidence: "classified",
      classification: "wall_light_camera_platform",
    };
  if (productCode === "T8171" && type === 60013)
    return {
      code: "SOLOCAM_E42_CONFIGURATION_60013",
      name: "SoloCam E42 configuration field 60013",
      confidence: "classified",
      classification: "camera_configuration",
    };
  if (wiredCameraPlatformModels.has(productCode ?? "") && type === 7000)
    return {
      code: "WIRED_CAMERA_PLATFORM_7000",
      name: "Wired camera platform field 7000",
      confidence: "classified",
      classification: "wired_camera_platform",
    };
  if (productCode === "T87A0" && smartDisplayPlatformIds.has(type)) {
    const metadata = smartDisplayPlatformIds.get(type)!;
    return {
      code: `SMART_DISPLAY_PLATFORM_${type}`,
      name: metadata.name,
      confidence: "classified",
      classification: metadata.classification,
    };
  }
  if (productCode !== "T9000" && commonCameraPlatformIds.has(type))
    return {
      code: `CAMERA_PLATFORM_${type}`,
      name: `Camera platform field ${type}`,
      confidence: "classified",
      classification: "camera_platform",
    };
  if (stationPlatformIds.has(type))
    return {
      code: `STATION_PLATFORM_${type}`,
      name: `Station platform field ${type}`,
      confidence: "classified",
      classification: "station_platform",
    };
  if (deviceTelemetryIds.has(type))
    return {
      code: `DEVICE_TELEMETRY_${type}`,
      name: `Device telemetry field ${type}`,
      confidence: "classified",
      classification: "device_telemetry",
    };
  if (productCode === "T9000" && homeBaseProPlatformIds.has(type))
    return {
      code: `HOMEBASE_PRO_PLATFORM_${type}`,
      name: `HomeBase Pro platform field ${type}`,
      confidence: "classified",
      classification: "homebase_pro_platform",
    };
  if (productCode === "T8423" && wiredCameraSettingIds.has(type))
    return {
      code: `WIRED_FLOODLIGHT_SETTING_${type}`,
      name: `Wired floodlight setting field ${type}`,
      confidence: "classified",
      classification: "wired_floodlight_setting",
    };
  if (productCode === "T9000" && homeBaseProCellularReservedIds.has(type))
    return {
      code: `HOMEBASE_PRO_CELLULAR_RESERVED_${type}`,
      name: `HomeBase Pro cellular reserved field ${type}`,
      confidence: "classified",
      classification: "homebase_pro_cellular_reserved",
    };
  if (type >= 40003 && type <= 40012)
    return {
      code: `WIRED_CAMERA_PLATFORM_${type}`,
      name: `Wired camera platform field ${type}`,
      confidence: "classified",
      classification: "wired_camera_platform",
    };
  return undefined;
};

const knownMegaParameterTypes = new Set(
  [...Object.values(ParamType), ...Object.values(CommandType)]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    .map(String)
);

const megaParameterName = (type: number): string | undefined => {
  const paramName = ParamType[type];
  if (typeof paramName === "string") return paramName;
  const commandName = CommandType[type];
  return typeof commandName === "string" ? commandName : undefined;
};

const safeValueProfile = (value: unknown): string => {
  if (value === undefined || value === null || value === "") return "empty";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "decimal";
  if (typeof value !== "string") return Array.isArray(value) ? "array" : "object";
  if (/^-?\d+$/.test(value)) return "integer";
  if (/^-?(?:\d+\.\d*|\d*\.\d+)$/.test(value)) return "decimal";
  if (/^\d+(?:\.\d+){2,}(?:[-_][A-Za-z0-9.]+)?$/.test(value)) return "version";
  if (/^https?:\/\//i.test(value)) return "url";
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? "json_array" : parsed && typeof parsed === "object" ? "json_object" : "json_scalar";
  } catch {
    // Continue with a bounded Base64 shape check. Decoded contents are never retained.
  }
  if (value.length >= 4 && value.length <= 65536 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    try {
      const decoded = Buffer.from(value, "base64").toString("utf8");
      const parsed = JSON.parse(decoded);
      return Array.isArray(parsed)
        ? "base64_json_array"
        : parsed && typeof parsed === "object"
          ? "base64_json_object"
          : "base64";
    } catch {
      return "base64_or_text";
    }
  }
  return "text";
};

const safeStructuredValue = (value: unknown): unknown => {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || value.length > 65536) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    // Try the same bounded Base64 envelope accepted by safeValueProfile.
  }
  if (value.length < 4 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  try {
    return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
};

const safeShapeType = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "decimal";
  return typeof value;
};

/**
 * Return field names and primitive types only. Values, array contents, nested payloads and
 * identifier-like dynamic keys are deliberately omitted. This provides enough evidence to map
 * undocumented structures without leaking account or device data into diagnostics.
 */
const safeValueShape = (value: unknown): string | undefined => {
  const structured = safeStructuredValue(value);
  if (!structured || Array.isArray(structured) || typeof structured !== "object") return undefined;
  const fields = Object.entries(structured as Record<string, unknown>)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key))
    .slice(0, 32)
    .map(([key, fieldValue]) => `${key}:${safeShapeType(fieldValue)}`)
    .sort();
  return fields.length ? `object{${fields.join(",")}}` : "object{}";
};

/**
 * Build identifier/value-free, read-only catalogs from the native parameters actually reported by
 * each product. This is the fallback for accounts where Eufy's catalog endpoint succeeds but
 * returns an empty list. Unknown IDs remain explicit and can never be mistaken for writable DPs.
 */
export const buildObservedMegaProductCatalogs = (value: unknown): Record<string, MegaObservedProductCatalog> => {
  const inventory = value as { devices?: Array<Record<string, unknown>> };
  const byProduct = new Map<string, Set<number>>();
  const profilesByProduct = new Map<string, Map<number, Set<string>>>();
  const shapesByProduct = new Map<string, Map<number, Set<string>>>();
  for (const device of Array.isArray(inventory?.devices) ? inventory.devices : []) {
    const product = device.device_model ?? device.device_new_pn;
    if (typeof product !== "string" || !product || product.length > 64) continue;
    const types = byProduct.get(product) ?? new Set<number>();
    const profiles = profilesByProduct.get(product) ?? new Map<number, Set<string>>();
    const shapes = shapesByProduct.get(product) ?? new Map<number, Set<string>>();
    for (const param of Array.isArray(device.params) ? (device.params as Array<Record<string, unknown>>) : []) {
      const candidate = typeof param.param_type === "string" ? Number(param.param_type) : param.param_type;
      if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) {
        types.add(candidate);
        const valueProfiles = profiles.get(candidate) ?? new Set<string>();
        valueProfiles.add(safeValueProfile(param.param_value));
        profiles.set(candidate, valueProfiles);
        const shape = safeValueShape(param.param_value);
        if (shape) {
          const valueShapes = shapes.get(candidate) ?? new Set<string>();
          valueShapes.add(shape);
          shapes.set(candidate, valueShapes);
        }
      }
    }
    byProduct.set(product, types);
    profilesByProduct.set(product, profiles);
    shapesByProduct.set(product, shapes);
  }

  return Object.fromEntries(
    Array.from(byProduct.entries()).map(([productCode, types]) => [
      productCode,
      {
        productCode,
        data_point_list: Array.from(types)
          .sort((a, b) => a - b)
          .map((dp_id) => {
            const knownName = megaParameterName(dp_id);
            const metadata = classifyObservedMegaParameter(dp_id, productCode);
            const verified = knownName !== undefined || metadata?.confidence === "verified";
            return {
              code: knownName ?? metadata?.code ?? `param_${dp_id}`,
              dp_id,
              name: knownName ?? metadata?.name ?? `Unresolved parameter ${dp_id}`,
              mode: "ro" as const,
              data_type: "observed" as const,
              source: "native_inventory" as const,
              known: verified,
              confidence: verified
                ? ("verified" as const)
                : metadata
                  ? ("classified" as const)
                  : ("unresolved" as const),
              classification: knownName ? "legacy_enum" : (metadata?.classification ?? "unresolved"),
              value_profiles: Array.from(profilesByProduct.get(productCode)?.get(dp_id) ?? []).sort(),
              value_shapes: Array.from(shapesByProduct.get(productCode)?.get(dp_id) ?? []).sort(),
            };
          }),
      },
    ])
  );
};

/** Build an identifier-free summary from one already-decrypted native inventory response. */
export const summarizeMegaHouseInventory = (value: unknown): MegaHouseInventorySummary => {
  const inventory = value as { devices?: Array<Record<string, unknown>>; groups?: unknown[] };
  const devices = Array.isArray(inventory?.devices) ? inventory.devices : [];
  const groups = Array.isArray(inventory?.groups) ? inventory.groups : [];
  const models: Record<string, number> = {};
  const categories: Record<string, number> = {};
  const parameterCounts: number[] = [];
  const parameterTypes = new Set<string>();
  const verifiedObservedTypes = new Set<string>();
  const classifiedObservedTypes = new Set<string>();

  const addCount = (target: Record<string, number>, candidate: unknown): void => {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 64) return;
    target[candidate] = (target[candidate] ?? 0) + 1;
  };

  for (const device of devices) {
    const product = device.device_model ?? device.device_new_pn;
    addCount(models, product);
    addCount(categories, device.category);
    const params = Array.isArray(device.params) ? (device.params as Array<Record<string, unknown>>) : [];
    parameterCounts.push(params.length);
    for (const param of params) {
      const type = param?.param_type;
      if ((typeof type === "number" && Number.isFinite(type)) || (typeof type === "string" && type.length <= 64)) {
        const serializedType = String(type);
        parameterTypes.add(serializedType);
        const numericType = Number(type);
        const metadata = Number.isSafeInteger(numericType)
          ? classifyObservedMegaParameter(numericType, typeof product === "string" ? product : undefined)
          : undefined;
        if (metadata?.confidence === "verified") verifiedObservedTypes.add(serializedType);
        else if (metadata?.confidence === "classified") classifiedObservedTypes.add(serializedType);
      }
    }
  }

  const types = Array.from(parameterTypes).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return {
    deviceCount: devices.length,
    groupCount: groups.length,
    models,
    categories,
    parameters: {
      total: parameterCounts.reduce((sum, count) => sum + count, 0),
      minPerDevice: parameterCounts.length > 0 ? Math.min(...parameterCounts) : 0,
      maxPerDevice: parameterCounts.length > 0 ? Math.max(...parameterCounts) : 0,
      types,
      knownTypes: types.filter((type) => knownMegaParameterTypes.has(type) || verifiedObservedTypes.has(type)),
      classifiedTypes: types.filter(
        (type) =>
          !knownMegaParameterTypes.has(type) && !verifiedObservedTypes.has(type) && classifiedObservedTypes.has(type)
      ),
      unknownTypes: types.filter(
        (type) =>
          !knownMegaParameterTypes.has(type) && !verifiedObservedTypes.has(type) && !classifiedObservedTypes.has(type)
      ),
    },
  };
};

const GUEST_EVENT_FIELDS = "house_id|device_sns?|station_sns?|start_time|end_time|transaction|storage|categories|category|id_type|num|id|is_favorite|shared|pullup|exclude_guest|add_pns";
const GUEST_EVENT_FIELD_NAME = new RegExp(
  `\\b(?:param(?:eter)?|field|argument|invalid|missing|required|unknown|unsupported)(?:\\s*[:=]\\s*|\\s+)["'\x60]?(${GUEST_EVENT_FIELDS})\\b` +
  `|["'\x60]?(\\b(?:${GUEST_EVENT_FIELDS})\\b)["'\x60]?\\s+(?:is\\s+)?(?:invalid|missing|required|unsupported)\\b`,
);

/** Return only fixed labels from the vendor's untrusted message. */
function describeRejection(result: MegaResult): { field?: string; reason?: string } {
  const message = typeof result.msg === "string" ? result.msg.slice(0, 256).toLowerCase() : "";
  const match = GUEST_EVENT_FIELD_NAME.exec(message);
  const field = match?.[1] ?? match?.[2];
  const summary: { field?: string; reason?: string } = field ? { field } : {};
  if (result.code !== ResponseErrorCode.CODE_INPUT_PARAM_INVALID) return summary;
  let reason = "invalid_input";
  if (/\b(?:out of range|outside (?:the )?range)\b/.test(message)) reason = "out_of_range";
  else if (/\b(?:type mismatch|invalid type|wrong type)\b/.test(message)) reason = "type_mismatch";
  else if (field && /\b(?:missing|required)\b/.test(message)) reason = "missing_field";
  else if (field && /\b(?:unsupported|unknown)\b/.test(message)) reason = "unsupported_field";
  return { ...summary, reason };
}

/** HTTP status of a parsed gateway response, kept outside the result so result shapes are unchanged. */
const megaResponseStatus = new WeakMap<object, number>();

export class MegaHTTPApi {
  private readonly ab: string;
  private readonly osType: string;
  private readonly appName: string;
  private readonly appVersion: string;
  private readonly osVersion: string;
  private readonly phoneModel: string;
  private readonly minIntervalMs: number;

  private got!: any;
  private securityThrottle?: <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A) => Promise<R>;
  private nativeCipherCache = new Map<string, {expires: number; ciphers: Ciphers}>();
  private throttle!: <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A) => Promise<R>;

  /** Resolved domains from estimate_domain (eufy_security, etc). */
  private domains: Record<string, string> = {};
  private megaDomain = "";

  /** One identity per cluster host (e.g. app-openapi-eu-pr.eufy.com). */
  private identities = new Map<string, MegaIdentity>();
  private securityIdentities = new Map<string, MegaIdentity>();
  private securityIdentityTokens = new Map<string, string | undefined>();
  private securityKeyExchanges = new Map<string, Promise<MegaIdentity>>();

  /** eufy.com auth token (from passport/login on the new backend). */
  private authToken?: string;
  /** Unix seconds when authToken expires (from login `token_expires_at`). */
  private tokenExpiresAt?: number;
  private userId?: string;

  constructor(opts: MegaApiOptions) {
    this.ab = opts.ab.toLowerCase();
    this.osType = opts.osType ?? "android";
    this.appName = opts.appName ?? "eufy_mega";
    this.appVersion = opts.appVersion ?? (this.osType === "android" ? "6.0.80_28612" : "6.0.50_260612140706");
    this.osVersion = opts.osVersion ?? (this.osType === "android" ? "14" : "26.5.1");
    this.phoneModel = opts.phoneModel ?? (this.osType === "android" ? "Pixel 8" : "iPhone 17 Pro");
    if (opts.openudid) this.openudid = opts.openudid;
    this.minIntervalMs = opts.minRequestIntervalMs ?? 3000;
  }

  public async init(): Promise<void> {
    const { default: pThrottle } = await import("p-throttle");
    const { default: got } = await import("got");
    this.got = got;
    this.throttle = pThrottle({ limit: 1, interval: this.minIntervalMs });
    this.securityThrottle = pThrottle({ limit: 1, interval: this.minIntervalMs });
  }

  private get gtoken(): string | undefined {
    return this.userId ? md5(this.userId).toString() : undefined;
  }

  /** Stable per-install device id (uuid-ish, 32 hex). Restored from a persisted session. */
  private openudid = generateKeyIdent();

  /**
   * Low-level signed/encrypted POST to a v6 host.
   *
   * X-Signature covers the ENCRYPTED VALUE (the base64 ciphertext), not the JSON wrapper: for
   * key/exchange the body is `{"client_public_key":"<b64>"}` but only `<b64>` is signed; for
   * regular requests the body IS the ciphertext, so signed value == body.
   *
   * No got-level retry: the timestamp/nonce/signature are computed once per call and the backend
   * enforces a replay/timestamp window, so a got retry would resend a frozen signature and be
   * rejected. Retry above this method (recomputing the signature) if needed.
   *
   * @param host    full host (e.g. app-passport-eu-pr.eufy.com)
   * @param path    request path
   * @param payload plaintext object (encrypted with the cluster identity sharedKey)
   * @param identity cluster identity; if omitted, bootstrap mode (presetKey) is used
   */
  private async signedPost(
    host: string,
    path: string,
    payload: unknown,
    identity?: MegaIdentity,
    bootstrap?: { keyIdent: string; encryptedValue: string; presetKey?: string },
    signal?: AbortSignal,
    expectedAuthToken?: string,
    extraHeaders: Record<string, string> = {},
    rejectRedirects = false,
  ): Promise<MegaResult> {
    const ts = `${Math.floor(Date.now() / 1000)}`;
    const nonce = generateKeyIdent();

    let body: string;
    let signedValue: string;
    let signingKey: string;
    let keyIdent: string;

    if (bootstrap !== undefined) {
      body = JSON.stringify({ client_public_key: bootstrap.encryptedValue });
      signedValue = bootstrap.encryptedValue;
      signingKey = bootstrap.presetKey ?? MEGA_PRESET_KEY;
      keyIdent = bootstrap.keyIdent;
    } else {
      if (!identity) throw new Error("signedPost: identity required for non-bootstrap request");
      const aesKey = sharedKeyToAesKey(identity.sharedKey);
      body = megaEncryptBody(JSON.stringify(payload), aesKey);
      signedValue = body;
      signingKey = sharedKeySigningKey(identity.sharedKey);
      keyIdent = identity.keyIdent;
    }

    const headers: Record<string, string> = {
      accept: "application/json",
      "accept-charset": "UTF-8",
      "accept-language": `${this.ab}-${this.ab.toUpperCase()},${this.ab};q=0.9`,
      "app-name": this.appName,
      "app-version": this.appVersion,
      app_version: this.appVersion,
      "os-type": this.osType,
      os_type: this.osType,
      "os-version": this.osVersion,
      os_version: this.osVersion,
      "model-type": "PHONE",
      "phone-model": this.phoneModel,
      phone_model: this.phoneModel,
      openudid: this.openudid,
      "test-flag": "false",
      priority: "u=3, i",
      "user-agent": "ktor-client",
      "content-type": bootstrap === undefined && this.isSecurityAppHost(host) ? "text/plain" : "application/json",
      "x-encryption-info": "algo_ecdh",
      "x-key-ident": keyIdent,
      "x-request-ts": ts,
      "x-request-once": nonce,
      "x-replay-info": "replay",
      "x-signature": xSignature(signingKey, ts, nonce, signedValue),
      country: this.ab.toUpperCase(),
      language: this.ab,
      ab_code: this.ab,
      ...extraHeaders,
    };
    if (this.gtoken) headers.gtoken = this.gtoken;
    if (this.authToken) {
      headers["x-auth-token"] = this.authToken;
      headers.authorization = this.authToken;
    }

    rootHTTPLogger.debug("MegaApi request", { host, path, osType: this.osType, keyIdent });

    const throttle = this.isSecurityAppHost(host) ? this.securityThrottle ?? this.throttle : this.throttle;
    const send = throttle(async () => {
      signal?.throwIfAborted();
      if (expectedAuthToken !== undefined && expectedAuthToken !== this.authToken) throw new Error("Security request authentication changed");
      return await this.got(`https://${host}${path}`, {
        method: "POST",
        headers,
        body,
        responseType: "text",
        throwHttpErrors: false,
        retry: { limit: 0 },
        ...(rejectRedirects ? { followRedirect: false } : {}),
        ...(signal ? { signal } : {}),
        ...(this.isSecurityAppHost(host) ? { timeout: { request: 8000 } } : {}),
      });
    });
    const resp = await send();
    const responseText: string = resp.body ?? "";
    let parsed: MegaResult;
    try {
      parsed = JSON.parse(responseText) as MegaResult;
    } catch {
      throw Object.assign(new Error(`${host}${path} → HTTP ${resp.statusCode}, non-JSON body (${responseText.length} bytes)`),
        { httpStatus: resp.statusCode as number, requestStage: bootstrap ? "key_exchange" : "endpoint" });
    }
    if (rejectRedirects && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
      throw Object.assign(new Error("Unexpected security gateway response envelope"),
        { httpStatus: resp.statusCode as number, invalidEnvelope: true });
    }
    if (parsed && typeof parsed === "object") megaResponseStatus.set(parsed, resp.statusCode);
    rootHTTPLogger.debug("MegaApi response", { host, path, status: resp.statusCode, code: parsed.code });

    if (
      parsed.code === ResponseErrorCode.CODE_NEED_NEGOTIATE_KEY ||
      parsed.code === ResponseErrorCode.CODE_SIGNATURE_ERROR ||
      (identity !== undefined && [403, 463].includes(parsed.code))
    ) {
      rootHTTPLogger.info("MegaApi identity rejected — evicting cached identities to force re-handshake", {
        code: parsed.code,
      });
      if (this.isSecurityAppHost(host)) {
        if (!identity || this.securityIdentities.get(host) === identity) {
          this.securityIdentities.delete(host);
          this.securityIdentityTokens.delete(host);
        }
      } else {
        this.identities.clear();
      }
    }
    return parsed;
  }

  /** Decrypt a v6 response `data` field with a cluster identity sharedKey. */
  public decryptForCluster(identity: MegaIdentity, dataB64: string): string {
    return megaDecryptBody(dataB64, sharedKeyToAesKey(identity.sharedKey));
  }

  /** Resolve the region's mega domain + product domains. Body is cleartext JSON. */
  public async estimateDomain(): Promise<Record<string, string>> {
    const host = `mega-${this.ab === "us" ? "us" : "eu"}-pr.eufy.com`;
    const send = this.throttle(async () =>
      this.got(`https://${host}/passport/estimate_domain`, {
        method: "POST",
        headers: {
          "app-name": this.appName,
          "app-version": this.appVersion,
          "os-type": this.osType,
          "content-type": "application/json",
        },
        json: { ab: this.ab, mode: 1 },
        responseType: "json",
        throwHttpErrors: false,
      })
    );
    const resp = await send();
    const result = resp.body as MegaResult;
    if (result.code !== 0) throw new Error(`estimate_domain failed: ${result.code} ${result.msg}`);
    const data = result.data as { domain: string; product_domains: Record<string, string> };
    this.megaDomain = data.domain;
    this.domains = data.product_domains;
    rootHTTPLogger.info("MegaApi estimate_domain", { megaDomain: this.megaDomain, domains: this.domains });
    return this.domains;
  }

  /**
   * Perform a key/exchange against a cluster's openapi host and cache the identity.
   * @param openapiHost e.g. app-openapi-eu-pr.eufy.com
   */
  private isSecurityAppHost(host: string): boolean {
    return /^security-app(?:-(?:eu|ie))?\.eufylife\.com$/.test(host);
  }

  public async keyExchange(openapiHost: string, signal?: AbortSignal, rejectRedirects = false): Promise<MegaIdentity> {
    signal?.throwIfAborted();
    const security = this.isSecurityAppHost(openapiHost), token = this.authToken;
    const cached = (security ? this.securityIdentities : this.identities).get(openapiHost);
    if (cached && (!security || this.securityIdentityTokens.get(openapiHost) === token)) return cached;
    const flightKey = `${openapiHost}\n${token ?? ""}\n${rejectRedirects}`;
    const joining = security ? this.securityKeyExchanges.get(flightKey) : undefined;
    if (joining) return joining;
    const exchange = this.exchangeIdentity(openapiHost, security, token, signal, rejectRedirects);
    if (!security) return exchange;
    this.securityKeyExchanges.set(flightKey, exchange);
    try { return await exchange; }
    finally { if (this.securityKeyExchanges.get(flightKey) === exchange) this.securityKeyExchanges.delete(flightKey); }
  }

  private async exchangeIdentity(host: string, security: boolean, token: string | undefined, signal: AbortSignal | undefined,
                                 rejectRedirects: boolean): Promise<MegaIdentity> {
    const preset = security ? SECURITY_PRESET_KEY : MEGA_PRESET_KEY;
    const { ecdh, clientPublicKeyBody, clientPublicKey, keyIdent } = buildKeyExchange(preset);
    const result = await this.signedPost(host, security ? "/v3/openapi/oauth/key/exchange" : "/openapi/oauth/key/exchange", undefined, undefined, {
      keyIdent, encryptedValue: clientPublicKeyBody, presetKey: preset,
    }, signal, security ? token : undefined, {}, rejectRedirects);
    signal?.throwIfAborted();
    const httpStatus = megaResponseStatus.get(result);
    if (result.code !== 0 || (rejectRedirects && httpStatus !== 200)) {
      throw Object.assign(new Error(`key/exchange failed on ${host}: ${result.code}`), {
        httpStatus, vendorCode: Number.isSafeInteger(result.code) ? result.code : undefined,
        requestStage: "key_exchange",
      });
    }
    if (security && token !== this.authToken) throw new Error("Security identity authentication changed during exchange");
    let identity: MegaIdentity;
    try {
      const serverPubEnc = (result.data as { server_public_key: string }).server_public_key;
      identity = finalizeKeyExchange(ecdh, serverPubEnc, keyIdent, clientPublicKey, preset);
    } catch (error) {
      if (!rejectRedirects) throw error;
      throw Object.assign(new Error("Invalid security key exchange response"), { httpStatus });
    }
    (security ? this.securityIdentities : this.identities).set(host, identity);
    if (security) this.securityIdentityTokens.set(host, token);
    rootHTTPLogger.info("MegaApi key/exchange ok", { openapiHost: host });
    return identity;
  }

  /**
   * Region cluster host for a service, e.g. "passport" → app-passport-eu-pr.eufy.com.
   *
   * Derived from the `domain` returned by {@link estimateDomain} (the server decides the region,
   * the client does not guess it) by replacing the `mega` prefix with `app-{service}` — the same
   * transform the app does in MegaAppDomain.createByMega. Falls back to a us/eu guess only when
   * estimate_domain has not run yet (e.g. the bootstrap key/exchange before login).
   */
  public clusterHost(service: string): string {
    if (this.megaDomain && this.megaDomain.startsWith("mega-")) {
      return this.megaDomain.replace(/^mega-/, `app-${service}-`);
    }
    const region = this.ab === "us" ? "us" : "eu";
    return `app-${service}-${region}-pr.eufy.com`;
  }

  public getDomains(): Record<string, string> {
    return this.domains;
  }
  public getIdentity(host: string): MegaIdentity | undefined {
    return (this.isSecurityAppHost(host) ? this.securityIdentities : this.identities).get(host);
  }
  public setAuth(authToken: string, userId: string): void {
    this.authToken = authToken;
    this.userId = userId;
  }

  /**
   * Export the full session so a later run can resume WITHOUT a fresh login/2FA.
   *
   * Mirrors the legacy HTTPApi's `persistentData`: once authenticated you ARE authenticated —
   * persist the token + user_id + the per-cluster ECDH identities (keyIdent/sharedKey) + the
   * stable device id. As long as the token hasn't expired, `restoreSession()` lets every signed
   * call go straight through (no estimate_domain / key/exchange / login replay).
   */
  public exportSession(loginHash?: string): MegaSession {
    return {
      ab: this.ab,
      openudid: this.openudid,
      login_hash: loginHash,
      cloud_token: this.authToken,
      cloud_token_expiration: this.tokenExpiresAt,
      user_id: this.userId,
      domains: this.domains,
      megaDomain: this.megaDomain,
      identities: Object.fromEntries(this.identities),
    };
  }

  /** Restore a session previously produced by {@link exportSession}. */
  public restoreSession(s: MegaSession): void {
    if (s.openudid) this.openudid = s.openudid;
    this.authToken = s.cloud_token;
    this.userId = s.user_id;
    this.tokenExpiresAt = s.cloud_token_expiration;
    this.domains = s.domains ?? {};
    this.megaDomain = s.megaDomain ?? "";
    this.identities = new Map(Object.entries(s.identities ?? {}).filter(([host]) => !this.isSecurityAppHost(host)));
    this.securityIdentities.clear();
    this.securityIdentityTokens.clear();
    this.nativeCipherCache.clear();
  }

  /**
   * True if we hold a non-expired auth token (60s safety margin) → no login replay needed.
   * An unknown expiry is treated as invalid (forces a relogin) rather than valid-forever.
   */
  public hasValidSession(): boolean {
    if (!this.authToken || !this.userId) return false;
    if (!this.tokenExpiresAt) return false;
    if (Date.now() / 1000 >= this.tokenExpiresAt - 60) return false;
    return true;
  }

  /** Generic signed/encrypted call once an identity exists for the host's cluster. */
  public async call(host: string, path: string, payload: unknown): Promise<MegaResult> {
    return (await this.callWithIdentity(host, path, payload)).result;
  }

  /**
   * Run one v6 call and repair a rejected cached identity exactly once.
   *
   * Eufy's v6 gateway can invalidate a previously persisted ECDH identity while the auth token is
   * still valid. The gateway then answers with 4404/4416. `signedPost()` evicts the rejected
   * identity; this helper completes a fresh key exchange and resends the request with a new
   * timestamp, nonce and signature. Retrying more than once would only increase the risk of WAF
   * throttling and cannot repair a genuinely invalid account session.
   */
  private async callWithIdentity(
    host: string,
    path: string,
    payload: unknown,
    signal?: AbortSignal,
    expectedAuthToken?: string,
    extraHeaders: Record<string, string> = {},
    singleAttempt = false,
    rejectRedirects = singleAttempt,
  ): Promise<{ result: MegaResult; identity: MegaIdentity }> {
    const openapiHost = this.isSecurityAppHost(host) ? host : this.clusterHost("openapi");

    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      if (expectedAuthToken !== undefined && expectedAuthToken !== this.authToken) throw new Error("Security request authentication changed");
      const identity = await this.keyExchange(openapiHost, signal, rejectRedirects);
      signal?.throwIfAborted();
      if (expectedAuthToken !== undefined && expectedAuthToken !== this.authToken) throw new Error("Security request authentication changed");
      const result = await this.signedPost(host, path, payload, identity, undefined, signal, expectedAuthToken, extraHeaders, rejectRedirects);
      if (expectedAuthToken !== undefined && expectedAuthToken !== this.authToken) throw new Error("Security request authentication changed");
      const identityRejected =
        result.code === ResponseErrorCode.CODE_NEED_NEGOTIATE_KEY ||
        result.code === ResponseErrorCode.CODE_SIGNATURE_ERROR || [403, 463].includes(result.code);

      // A redirect is final: its body, whatever vendor code it carries, never justifies a resend.
      const status = megaResponseStatus.get(result);
      const redirected = rejectRedirects && status !== undefined && status >= 300 && status < 400;
      if (singleAttempt || redirected || !identityRejected || attempt === 1) return { result, identity };

      rootHTTPLogger.info("MegaApi retrying request after fresh key exchange", {
        host,
        path,
        code: result.code,
      });
      // signedPost() has already evicted the rejected identity. The next loop performs a fresh
      // key/exchange and, importantly, recomputes the request timestamp/nonce/signature.
    }

    throw new Error("MegaApi identity recovery exhausted unexpectedly");
  }

  /** {@link call} + decrypt the `data` field. Throws on non-zero code. */
  public async callDecrypted(service: string, path: string, payload: unknown = {}, category?: "eufy_home"): Promise<unknown> {
    const { result, identity } = await this.callWithIdentity(this.clusterHost(service), path, payload,
      undefined, undefined, category ? { category } : undefined);
    if (result.code !== 0) {
      throw Object.assign(new Error(`${path} failed: ${result.code} ${result.msg}`), {
        vendorCode: Number.isSafeInteger(result.code) ? result.code : undefined,
        httpStatus: megaResponseStatus.get(result),
        requestStage: "endpoint",
      });
    }
    if (typeof result.data !== "string") {
      rootHTTPLogger.warn("MegaApi response data is not an encrypted string (protocol drift?)", { path });
      return result.data;
    }
    return JSON.parse(this.decryptForCluster(identity, result.data));
  }

  /** Run one documented, read-only station inventory request with an existing session. */
  public async queryHomeBaseCloudInventory(
    query: "hub_inventory" | "device_descriptor" | "guest_camera_inventory", houseId: string, homeCategory: boolean,
  ): Promise<unknown> {
    const token = this.authToken;
    if (!token || !this.hasValidSession()) throw new Error("HomeBase query needs an active session");
    const securityInventory = query !== "device_descriptor";
    const securityPath = query === "hub_inventory" ? "/v3/app/get_hub_list" : "/v3/app/get_devs_list";
    const region = /-(us|eu|ie)-pr\.eufy\.com$/.exec(this.clusterHost("openapi"))?.[1];
    if (securityInventory && !region) throw new Error("Unsupported security service region");
    const host = securityInventory
      ? (region === "us" ? "security-app.eufylife.com" : `security-app-${region}.eufylife.com`)
      : this.clusterHost("devicerelation");
    const headers: Record<string, string> = securityInventory ? { category: "eufy_security", "app-tab": "eufy_security" }
      : homeCategory ? { category: "eufy_home" } : {};
    const signal = AbortSignal.timeout(15_000);
    try {
      const now = new Date();
      const { result, identity } = await this.callWithIdentity(
        host, securityInventory ? securityPath : "/app/devicerelation/get_devices_info",
        securityInventory ? { device_sn: "", station_sn: "", num: 1000, page: 0, orderby: "",
          time_zone: -now.getTimezoneOffset() * 60_000, event_num_type: 1, transaction: String(now.getTime()) }
          : { house_id: houseId, attribute: 7 },
        signal, token, headers, true,
      );
      const httpStatus = megaResponseStatus.get(result);
      if (result.code !== 0 || httpStatus !== 200) {
        throw Object.assign(new Error("HomeBase inventory endpoint was unavailable"), {
          vendorCode: Number.isSafeInteger(result.code) ? result.code : undefined,
          httpStatus, requestStage: "endpoint",
        });
      }
      return typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
    } catch (error) {
      if (signal.aborted) throw Object.assign(new Error("HomeBase inventory request timed out"), { code: "ETIMEDOUT" });
      throw error;
    }
  }

  /** Verify that inventory membership is bound to this session's user. */
  public isAuthenticatedMember(userId: unknown): userId is string {
    return this.hasValidSession() && typeof userId === "string" && userId === this.userId;
  }

  /** Read one station key from the current signed-in account. Never persist the response. */
  public async getGuestStationConnectionKey(serial: string, category = "eufy_security"): Promise<{ key: string; expires: number } | undefined> {
    if (!this.hasValidSession() || !/^[A-Z0-9]{8,32}$/.test(serial) || !/^eufy_[a-z_]{1,32}$/.test(category)) {
      return undefined;
    }
    const token = this.authToken;
    const response = await this.callDecrypted("devicerelation", "/app/devicerelation/get_dsk_keys", {
      device_dsks: [{ device_sn: serial, category, invalid_dsk: "" }],
      invalid_dsks: { [serial]: "" },
      station_sns: [serial],
    }) as { device_dsks?: unknown[] } | undefined;
    if (token !== this.authToken || !this.hasValidSession() ||
        !Array.isArray(response?.device_dsks) || response.device_dsks.length !== 1) return undefined;
    const row = response.device_dsks[0] as Record<string, unknown> | null;
    if (row?.device_sn !== serial || row.enabled === false || row.enabled === 0 ||
        typeof row.dsk_key !== "string" || !/^\S{1,256}$/.test(row.dsk_key) ||
        typeof row.expiration !== "number" || !Number.isSafeInteger(row.expiration) ||
        row.expiration <= Date.now() / 1000 + 60) return undefined;
    return { key: row.dsk_key, expires: row.expiration * 1000 };
  }

  /** Station-scoped native cipher read, using the security gateway's own ECDH identity. */
  public async getSecurityCiphers(
    cipherIDs: number[], userID: string, stationSN: string, requiredKey?: "ecc" | "rsa",
    serialField: "station_sn" | "sn" = requiredKey === "rsa" ? "sn" : "station_sn",
  ): Promise<Ciphers> {
    if (!this.authToken || !this.userId) throw new Error("Native security cipher read requires authentication");
    if (!cipherIDs.length || cipherIDs.length > 32 || cipherIDs.some(id => !Number.isInteger(id) || id < 0 || id > 65535))
      throw new Error("Invalid native cipher request");
    const region = /-(us|eu|ie)-pr\.eufy\.com$/.exec(this.clusterHost("openapi"))?.[1];
    if (!region) throw new Error("Unsupported security service region");
    const host = region === "us" ? "security-app.eufylife.com" : `security-app-${region}.eufylife.com`;
    const requestToken = this.authToken;
    const cacheKey = JSON.stringify([requestToken, userID, stationSN, serialField, [...cipherIDs].sort((a,b)=>a-b)]);
    const cached = this.nativeCipherCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.ciphers;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Native security cipher lookup timed out")); }, 15000);
    });
    try {
      const { result, identity } = await Promise.race([this.callWithIdentity(host, "/v3/app/cipher/get_ciphers", {
        cipher_ids: cipherIDs, user_id: userID, [serialField]: stationSN,
      }, controller.signal, requestToken), deadline]);
      if (requestToken !== this.authToken) throw new Error("Security request authentication changed");
      if (result.code !== 0) throw new Error(`Native security cipher request failed: ${result.code}`);
      const decoded = typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
      const rows = Array.isArray(decoded) ? decoded : decoded?.ciphers ?? decoded?.data;
      if (!Array.isArray(rows)) return {};
      const ciphers: Ciphers = {};
      for (const row of rows) {
        const id = Number(row?.cipher_id);
        if (!cipherIDs.includes(id)) continue;
        const rsa = typeof row.private_key === "string" && row.private_key.length <= 16384 ? row.private_key : "";
        const ecc = typeof row.ecc_private_key === "string" && /^[a-f0-9]{64}$/i.test(row.ecc_private_key) ? row.ecc_private_key : undefined;
        if (rsa || ecc) ciphers[id] = {cipher_id: id, user_id: userID, private_key: rsa, ecc_private_key: ecc};
      }
      if (Object.keys(ciphers).length === new Set(cipherIDs).size) {
        if (this.nativeCipherCache.size >= 128) this.nativeCipherCache.delete(this.nativeCipherCache.keys().next().value!);
        this.nativeCipherCache.set(cacheKey, {expires: Date.now() + 15 * 60 * 1000, ciphers});
      }
      return ciphers;
    } finally { if (timer) clearTimeout(timer); }
  }

  /**
   * One classic event request with the existing isolated Guest token, sent as a signed and encrypted
   * Mega request on the security gateway (the same transport as the native cipher read). The gateway
   * may first need its own key exchange, which is part of this single check.
   */
  public async probeGuestClassicVideoEvents(serial: string, houseId?: string): Promise<{
    stage: "key_exchange" | "catalog"; status?: number; vendorCode?: number; field?: string; rows?: unknown[];
    envelope: "rows" | "decrypted_no_rows" | "decrypt_failed" | "missing" | "non_json" | "exchange_failed" | "transport_failed";
  }> {
    const token = this.authToken;
    if (!token || !this.hasValidSession() || !/^[A-Z0-9]{8,32}$/.test(serial)) {
      throw new Error("Classic Guest history requires an existing scoped session");
    }
    const region = /-(us|eu|ie)-pr\.eufy\.com$/.exec(this.clusterHost("openapi"))?.[1];
    if (!region) throw new Error("Unsupported classic event service region");
    const host = region === "us" ? "security-app.eufylife.com" : `security-app-${region}.eufylife.com`;
    const now = Date.now();
    const end = Math.trunc(now / 1000);
    const home = houseId && /^[a-zA-Z0-9_-]{1,128}$/.test(houseId) ? houseId : "HOUSEID_ALL_DEVICE";
    const signal = AbortSignal.timeout(12_000);
    let identity: MegaIdentity;
    try {
      identity = await this.keyExchange(host, signal, true);
    } catch (error) {
      const details = error as { httpStatus?: unknown; vendorCode?: unknown } | null;
      return { stage: "key_exchange", envelope: "exchange_failed",
        ...(typeof details?.httpStatus === "number" ? { status: details.httpStatus } : {}),
        ...(typeof details?.vendorCode === "number" ? { vendorCode: details.vendorCode } : {}) };
    }
    let result: MegaResult;
    try {
      result = await this.signedPost(host, "/v2/event/app/get_all_video_record", {
        device_sn: serial, station_sn: "", house_id: home, start_time: end - 7 * 86400, end_time: end,
        exclude_guest: false, id: 0, id_type: 1, is_favorite: false, num: 40, pullup: true,
        shared: true, storage: StorageType.NONE, transaction: String(now),
      }, identity, undefined, signal, token, {}, true);
    } catch (error) {
      const details = error as { httpStatus?: unknown; invalidEnvelope?: boolean } | null;
      return typeof details?.httpStatus === "number"
        ? { stage: "catalog", status: details.httpStatus, envelope: details.invalidEnvelope ? "missing" : "non_json" }
        : { stage: "catalog", envelope: "transport_failed" };
    }
    if (token !== this.authToken) throw new Error("Classic Guest session changed");
    const status = megaResponseStatus.get(result);
    const vendorCode = Number.isSafeInteger(result.code) ? result.code : undefined;
    if (status !== 200 || vendorCode !== 0) {
      const { field } = describeRejection(result);
      return { stage: "catalog", status, vendorCode, envelope: "missing", ...(field ? { field } : {}) };
    }
    let data: unknown = result.data;
    if (typeof data === "string") {
      try { data = JSON.parse(this.decryptForCluster(identity, data)); }
      catch { return { stage: "catalog", status, vendorCode, envelope: "decrypt_failed" }; }
    }
    const list = Array.isArray(data) ? data : (data as { event_infos?: unknown } | null)?.event_infos;
    const rows = Array.isArray(list) ? list.slice(0, 40) : undefined;
    return { stage: "catalog", status, vendorCode, envelope: rows ? "rows" : "decrypted_no_rows", rows };
  }

  /** Read the signed-in account's saved event metadata for a single Guest camera. */
  public async getGuestLocalEventHistory(serial: string, houseId?: string, singleAttempt = false, stationSerial?: string): Promise<unknown> {
    if (singleAttempt && (!stationSerial || !/^[A-Z0-9]{8,32}$/.test(stationSerial) || stationSerial === serial))
      throw new Error("Regional Guest probe requires its discovered S380 parent");
    const token = this.authToken;
    if (!token || !this.hasValidSession() || !/^[A-Z0-9]{8,32}$/.test(serial))
      throw new Error("Guest saved events require a scoped authenticated camera");
    const host = this.clusterHost("event");
    if (!/^app-event-(us|eu|ie)-pr\.eufy\.com$/.test(host))
      throw new Error("Unsupported event service region");
    const end = Math.trunc(Date.now() / 1000);
    const discoveredHome = houseId && /^[a-zA-Z0-9_-]{1,128}$/.test(houseId) ? houseId : undefined;
    const home = singleAttempt ? "HOUSEID_ALL_DEVICE" : discoveredHome;
    const payload = {
      device_sns: [serial], station_sns: singleAttempt && stationSerial ? [stationSerial] : [],
      start_time: end - 7 * 86400, end_time: end,
      ...(home ? { house_id: home } : {}),
      num: 40, id: 0, id_type: 1, is_favorite: false,
      storage: StorageType.NONE, shared: true, pullup: true, exclude_guest: false, transaction: 0,
      categories: [], add_pns: [],
    };
    const signal = AbortSignal.timeout(12_000);
    const headers = { category: "eufy_security" };
    // The one-shot probe also forbids the identity-recovery retry. The ordinary lookup keeps that
    // retry but never follows a redirect with its signed body and auth token.
    const { result, identity } = await this.callWithIdentity(
      host, "/app/events/list", payload, signal, token, headers, singleAttempt, true);
    const httpStatus = megaResponseStatus.get(result);
    // Redirects are never followed; a 3xx status is a rejection even when its body parses as success.
    const redirected = httpStatus !== undefined && httpStatus >= 300 && httpStatus < 400;
    if (result.code !== 0 || redirected || (singleAttempt && httpStatus !== 200)) {
      rootHTTPLogger.info("Guest app event-list request rejected", {
        ...(singleAttempt ? { probe: true } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        vendorCode: Number.isSafeInteger(result.code) ? result.code : null,
        ...describeRejection(result),
      });
      throw new Error("Guest saved event lookup was rejected");
    }
    return typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
  }

  /**
   * MQTT connection info for the v6 backend (`devicemanage/get_user_mqtt_info`).
   * This is how events are pushed in v6 — broker endpoint + credentials + topics, returned
   * dynamically (unlike the legacy static `security-mqtt-eu.eufylife.com`). Decrypted.
   */
  public async getUserMqttInfo(): Promise<MegaUserMqttInfo> {
    return (await this.callDecrypted("devicemanage", "/app/devicemanage/get_user_mqtt_info", {})) as MegaUserMqttInfo;
  }

  /**
   * Build the full AWS IoT MQTT connection config for the v6 event channel. Fetches the per-user
   * certificate/credentials and combines them with the client identity so a consumer can connect
   * without touching MegaHTTPApi internals.
   *
   * NOTE: SCAFFOLDING — there is no MQTT subscriber consuming this yet. The v6 AWS IoT channel
   * only serves devices flagged `is_support_mqtt`; ordinary cameras/sensors are delivered over
   * FCM ({@link registerPushToken}). This builder is shipped ahead of a follow-up MQTT-consumer
   * change so that change won't need to touch MegaHTTPApi. It is NOT a live event path today.
   *
   * The `clientId` format is mandatory for the AWS IoT policy (decompiled `createClientId`):
   * `android-{app_name}-{user_id}-{openudid}`. Topics carry `PN`/`SN` placeholders to fill per
   * device. Requires a valid session.
   */
  public async getMqttConnectConfig(): Promise<MegaMqttConnectConfig> {
    const info = await this.getUserMqttInfo();
    return {
      endpoint: info.endpoint_addr,
      port: 8883,
      clientId: `android-${this.appName}-${info.user_id}-${this.openudid}`,
      thingName: info.thing_name,
      userId: info.user_id,
      certificatePem: info.certificate_pem,
      privateKey: info.private_key,
      awsRootCaPem: info.aws_root_ca1_pem,
      topics: {
        subCmd: "cmd/eufy_security/PN/SN/res",
        stateInfo: "synq/eufy_life/PN/SN/state_info",
        pubCmd: "cmd/eufy_security/PN/SN/req",
      },
    };
  }

  /**
   * Register an FCM push token on the v6 backend (`push/register_push_token`).
   *
   * Body (decompiled `PushManager.uploadToken`): `{token, is_notification_enable, voip_token}`.
   * There is NO platform/type field in the body — the backend routes FCM vs APNs purely by the
   * `os-type` header + the `x-key-ident` identity this request is signed under. So this MUST run
   * on an `os-type: android` identity (the default here) for events to be delivered over FCM.
   */
  public async registerPushToken(fcmToken: string): Promise<MegaResult> {
    return this.call(this.clusterHost("push"), "/app/push/register_push_token", {
      token: fcmToken,
      is_notification_enable: true,
      voip_token: fcmToken,
    });
  }

  /** Complete the push registration used by the Security saved-event listener on the same session. */
  public async registerGuestSavedPushToken(fcmToken: string, cancellation: AbortSignal): Promise<{
    stage: "mega_register" | "security_register" | "security_check";
    status: "registered" | "registration_rejected" | "registration_failed";
    vendorCode?: number;
  }> {
    const token = this.authToken;
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]);
    let stage: "mega_register" | "security_register" | "security_check" = "mega_register";
    const region = /-(us|eu|ie)-pr\.eufy\.com$/.exec(this.clusterHost("openapi"))?.[1];
    if (!token || !this.hasValidSession() || !region || !fcmToken || signal.aborted) {
      return { stage, status: "registration_failed" };
    }
    const securityHost = region === "us" ? "security-app.eufylife.com" : `security-app-${region}.eufylife.com`;
    const steps = [
      { stage: "mega_register", host: this.clusterHost("push"), path: "/app/push/register_push_token",
        body: { token: fcmToken, is_notification_enable: true, voip_token: "" } },
      { stage: "security_register", host: securityHost, path: "/v1/apppush/register_push_token",
        body: { token: fcmToken, is_notification_enable: true, transaction: String(Date.now()) } },
      { stage: "security_check", host: securityHost, path: "/v1/app/review/app_push_check",
        body: { app_type: "eufySecurity", transaction: String(Date.now()) } },
    ] as const;
    try {
      for (const step of steps) {
        stage = step.stage;
        const { result } = await this.callWithIdentity(step.host, step.path, step.body, signal, token, {}, true);
        signal.throwIfAborted();
        if (megaResponseStatus.get(result) !== 200 || result.code !== 0) {
          return { stage, status: "registration_rejected",
            ...(Number.isSafeInteger(result.code) ? { vendorCode: result.code } : {}) };
        }
      }
      return { stage, status: "registered" };
    } catch {
      return { stage, status: "registration_failed" };
    }
  }

  /** Encrypt the login password exactly like the legacy HTTPApi (ECDH vs LOGIN_SERVER_PUBLIC_KEY). */
  private encryptLoginPassword(password: string): { encrypted: string; clientSecretPub: string } {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const secret = ecdh.computeSecret(Buffer.from(LOGIN_SERVER_PUBLIC_KEY, "hex"));
    return {
      encrypted: encryptAPIData(password, secret),
      clientSecretPub: ecdh.getPublicKey("hex"),
    };
  }

  /** Validate the email exists on the new backend (the app does this before login). */
  public async validateEmail(email: string): Promise<MegaResult> {
    return this.call(this.clusterHost("passport"), "/passport/validate_email", { email, ab: this.ab });
  }

  /** The 2FA session id, shared between login (which triggers 2FA) and loginAfterTFA. */
  private loginId?: string;

  /**
   * Obtain a `login_id` (2FA session id). The app calls `passport/get_login_id` before login and
   * passes the SAME login_id to both the initial login and the post-2FA login. (Decompiled flow.)
   */
  public async getLoginId(): Promise<string> {
    const result = await this.call(this.clusterHost("passport"), "/passport/get_login_id", {});
    if (result.code !== 0) throw new Error(`get_login_id failed: ${result.code} ${result.msg}`);
    const openapiHost = this.clusterHost("openapi");
    const identity = this.identities.get(openapiHost)!;
    const decoded = JSON.parse(this.decryptForCluster(identity, result.data as string)) as { login_id: string };
    this.loginId = decoded.login_id;
    rootHTTPLogger.info("MegaApi get_login_id", { loginId: this.loginId });
    return this.loginId;
  }

  /**
   * Login against the v6 passport backend.
   *
   * The body sends `login_id: ""`: `get_login_id`/`getTouchId` is for biometric (TouchID) login
   * only and must not be called in the email+2FA flow. On success the backend returns code:0 even
   * when 2FA is still pending — the real state is in `fa_info.step` (26052), and the returned token
   * is provisional but still used to authenticate the subsequent sendVerifyCode + final login.
   *
   * @param verifyCode email 2FA code (omit on first call; pass it on retry after code 26052)
   * @param captcha    picture-captcha answer (pass it after code 100032/100033 — see {@link generateCaptcha})
   * @returns the full MegaResult. Codes the caller acts on: 26052 = email 2FA required;
   *          100032 = captcha required, 100033 = captcha answer incorrect. On success, token+user stored.
   */
  public async login(
    email: string,
    password: string,
    verifyCode?: string,
    captcha?: MegaCaptchaAnswer
  ): Promise<MegaResult> {
    const { encrypted, clientSecretPub } = this.encryptLoginPassword(password);
    const payload: Record<string, unknown> = {
      email,
      password: encrypted,
      ab: this.ab,
      client_secret_info: { public_key: clientSecretPub },
      answer: captcha?.answer ?? "",
      captcha_id: captcha?.captchaId ?? "",
      verify_code: verifyCode ?? "",
      login_id: "",
    };

    const result = await this.call(this.clusterHost("passport"), "/passport/login", payload);

    if (result.code === ResponseErrorCode.LOGIN_NEED_CAPTCHA || result.code === ResponseErrorCode.LOGIN_CAPTCHA_ERROR) {
      rootHTTPLogger.info("MegaApi login needs a captcha", { code: result.code });
      return result;
    }

    if (result.code === 0 && result.data) {
      const openapiHost = this.clusterHost("openapi");
      const identity = this.identities.get(openapiHost)!;
      const decoded = JSON.parse(this.decryptForCluster(identity, result.data as string)) as Record<string, unknown>;

      const authToken = (decoded.auth_token ?? decoded.token) as string;
      const userId = (decoded.user_id ?? decoded.userId) as string;
      this.setAuth(authToken, userId);
      if (typeof decoded.token_expires_at === "number") this.tokenExpiresAt = decoded.token_expires_at;

      const faInfo = decoded.fa_info as { step?: number } | undefined;
      if (faInfo?.step === ResponseErrorCode.CODE_NEED_VERIFY_CODE) {
        rootHTTPLogger.info("MegaApi login needs 2FA (token stored for verify_code)", { step: faInfo.step });
        return { ...result, code: ResponseErrorCode.CODE_NEED_VERIFY_CODE, msg: "2FA verify code required" };
      }
      rootHTTPLogger.info("MegaApi login ok");
    }
    return result;
  }

  /**
   * Request the email 2FA code (after login indicates fa_info.step 26052).
   *
   * Exact payload confirmed by decompiling the Ijiami-packed `SendVerifyCodeRequest`
   * (dumped from process memory): the 2FA-login send is `{message_type, biz_type, transaction}`
   * with `biz_type = 1004` (BIZ_TYPE_TFA) and `message_type = 2` (TYPE_EMAIL). No captcha for send.
   */
  public async sendVerifyCode(_email?: string): Promise<MegaResult> {
    return this.call(this.clusterHost("push"), "/app/sendmsg/verify_code", {
      message_type: 2, // TYPE_EMAIL
      biz_type: 1004, // BIZ_TYPE_TFA
      transaction: `${Date.now()}`,
    });
  }

  /**
   * Fetch a picture captcha (after login returns 100032/100033). Body
   * `{captcha_type, biz_type}` (decompiled CaptchaManager.getCaptcha); the response `item` is a
   * base64 image the user must solve, then pass the answer + captcha_id back into {@link login}.
   */
  public async generateCaptcha(): Promise<MegaCaptcha> {
    const result = await this.call(this.clusterHost("passport"), "/passport/generate/captcha", {
      captcha_type: "PIC",
      biz_type: 0,
    });
    if (result.code !== 0) throw new Error(`generate/captcha failed: ${result.code} ${result.msg}`);
    const openapiHost = this.clusterHost("openapi");
    const identity = this.identities.get(openapiHost)!;
    const data =
      typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
    return data as MegaCaptcha;
  }

  private readonly thingDescriptions = new Map<string, unknown>();
  private thingDescriptionToken?: string;

  /** Read the app's product descriptions; retain last good descriptions on transient failure. */
  public async getThingsListDecrypted(productCodes: string[] = []): Promise<unknown> {
    const codes = [...new Set(productCodes)];
    if (codes.length > 64 || codes.some(code => !/^[A-Za-z0-9_-]{1,64}$/.test(code)))
      throw new Error("Invalid thing-description product codes");
    const token = this.authToken;
    if (this.thingDescriptionToken !== token) { this.thingDescriptions.clear(); this.thingDescriptionToken = token; }
    const deadline = Date.now() + 30000;
    const read = async (wanted: string[]): Promise<unknown[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(8000, deadline - Date.now())));
      try {
        const { result, identity } = await this.callWithIdentity(this.clusterHost("things"),
          "/app/things/get_things_list", { product_codes: wanted, code_time_map: {},
            rn_bundle_version: "9.9.9.9", use_network_version: true }, controller.signal,
          token, { "x-accept-encoding": "gzip" });
        if (result.code !== 0) throw new Error(`Thing-description request refused: ${result.code}`);
        const data = typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
        const list = (data as { things_list?: unknown[] } | null)?.things_list;
        if (!Array.isArray(list)) throw new Error("Thing-description reply has no list");
        for (const entry of list.slice(0, 64)) {
          const profile = (entry as { profile?: { product_code?: string } } | null)?.profile;
          if (profile?.product_code && /^[A-Za-z0-9_-]{1,64}$/.test(profile.product_code) && (!wanted.length || wanted.includes(profile.product_code)))
            this.thingDescriptions.set(profile.product_code, entry);
        }
        return list;
      } finally { clearTimeout(timer); }
    };
    try { await read(codes); }
    catch (error) {
      // Only a timed-out batch is split. Authentication/permission failures never fan out.
      if (codes.length <= 1 || !(error instanceof Error) || !/abort|timeout/i.test(error.name + error.message)) {
        if (!codes.some(code => this.thingDescriptions.has(code)) || token !== this.authToken) throw error;
      } else {
        for (const code of codes) {
          if (Date.now() >= deadline || token !== this.authToken) break;
          try { await read([code]); } catch { /* Other products retain their last good description. */ }
        }
      }
    }
    if (token !== this.authToken) throw new Error("Thing-description authentication changed");
    while (this.thingDescriptions.size > 64) this.thingDescriptions.delete(this.thingDescriptions.keys().next().value!);
    return { things_list: codes.length ? codes.map(code => this.thingDescriptions.get(code)).filter(Boolean) : [...this.thingDescriptions.values()] };
  }

  /**
   * Official AIoT/device-relation inventory. App 6.0.80 sends attribute=7 on Mega accounts
   * (the request model's older default is 3). This complements the security house inventory with
   * other current product families such as cleaning devices.
   */
  public async getDeviceRelationsDecrypted(houseId = "", attribute = 7): Promise<unknown> {
    if (!Number.isInteger(attribute) || attribute < 0 || attribute > 255) throw new Error("invalid attribute");
    if (houseId.length > 128) throw new Error("houseId is too long");
    return this.callDecrypted("devicerelation", "/app/devicerelation/get_device_list", {
      house_id: houseId,
      attribute,
    }, "eufy_home");
  }

  /** Rich per-device descriptors used by the v6 app to decide which properties/actions exist. */
  public async getDeviceDetailsDecrypted(houseId = "", attribute = 7, category?: "eufy_home"): Promise<unknown> {
    if (!Number.isInteger(attribute) || attribute < 0 || attribute > 255) throw new Error("invalid attribute");
    if (houseId.length > 128) throw new Error("houseId is too long");
    return this.callDecrypted("devicerelation", "/app/devicerelation/get_devices_info", {
      house_id: houseId,
      attribute,
    }, category);
  }

  /** Batch-query current OTA metadata without starting an upgrade. */
  public async getRomVersionsDecrypted(devices: MegaRomVersionRequest[]): Promise<unknown> {
    if (devices.length > 64) throw new Error("too many devices");
    const get_roms_param = devices.map((device) => {
      if (!device.device_type || device.device_type.length > 128) throw new Error("invalid device_type");
      if (!device.device_sn || device.device_sn.length > 128) throw new Error("invalid device_sn");
      if (!device.category || device.category.length > 128) throw new Error("invalid category");
      return device;
    });
    return this.callDecrypted("ota", "/app/ota/get_rom_versions", { get_roms_param });
  }

  /** Query one model's ROM metadata and retain diagnostics without its raw response or message. */
  public async getRomVersionDecrypted(device: MegaRomVersionRequest): Promise<
    | { outcome: "accepted"; httpStatus?: number; vendorCode: 0; data: unknown; envelopeFields: Record<string, string[]> }
    | { outcome: "http_error" | "vendor_error" | "invalid_reply" | "decode_error" | "request_error"; httpStatus?: number; vendorCode?: number }
  > {
    if (!device.device_type || device.device_type.length > 128) throw new Error("invalid device_type");
    if (!device.device_sn || device.device_sn.length > 128) throw new Error("invalid device_sn");
    if (!device.category || device.category.length > 128) throw new Error("invalid category");
    const token = this.authToken;
    if (!token) return { outcome: "request_error" };
    try {
      const { result, identity } = await this.callWithIdentity(
        this.clusterHost("ota"), "/app/ota/get_rom_version", device, AbortSignal.timeout(20_000), token,
      );
      const httpStatus = megaResponseStatus.get(result);
      const vendorCode = Number.isSafeInteger(result.code) ? result.code : undefined;
      if (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300)) {
        return { outcome: "http_error", httpStatus, vendorCode };
      }
      if (vendorCode === undefined) return { outcome: "invalid_reply", httpStatus };
      if (vendorCode !== 0) return { outcome: "vendor_error", httpStatus, vendorCode };
      try {
        const body = typeof result.data === "string" ? JSON.parse(this.decryptForCluster(identity, result.data)) : result.data;
        const data = body ?? (readOtaRecordList(result) !== undefined ? result : body);
        return { outcome: "accepted", httpStatus, vendorCode, data, envelopeFields: describeOtaReply(result, 1) };
      } catch {
        return { outcome: "decode_error", httpStatus, vendorCode };
      }
    } catch (error) {
      const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
      if (typeof status === "number") {
        return { outcome: status < 200 || status >= 300 ? "http_error" : "invalid_reply", httpStatus: status };
      }
      return { outcome: "request_error" };
    }
  }

  public async getSharedHomeInventoryDecrypted(houseId?: string): Promise<unknown> {
    return this.callDecrypted("house", "/app/house/get_devs_list", houseId ? { house_id: houseId } : {});
  }

  /** Homes visible to the authenticated account, including guest memberships. */
  public async getSharedHomeScopesDecrypted(): Promise<unknown> {
    return this.callDecrypted("house", "/app/house/get_house_list", {});
  }

  /**
   * Eufy-side native inventory (`house/get_devs_list`), decrypted.
   *
   * The official 6.0.80 app sends `house_id`, `categories`, and `add_pns`. The previous probe used
   * the legacy-shaped `{device_sn,num,orderby}` body, which is accepted inconsistently and cannot
   * express v6 category/product filtering. Empty arrays return the account's generally supported
   * security inventory; special accessories may require app-supplied category/PN allowlists.
   */
  public async getHouseInventoryDecrypted(request: MegaHouseInventoryRequest = {}): Promise<unknown> {
    return this.callDecrypted("house", "/app/house/get_devs_list", {
      house_id: request.house_id ?? "",
      categories: request.categories ?? [],
      add_pns: request.add_pns ?? [],
    });
  }

  /** Backward-compatible name retained for downstream probes. */
  public async getDevsListDecrypted(request: MegaHouseInventoryRequest = {}): Promise<unknown> {
    return this.getHouseInventoryDecrypted(request);
  }

  /**
   * Return only non-sensitive inventory aggregates. Never includes names, serials, network data,
   * member/account fields, P2P credentials, device keys, or parameter values.
   */
  public async getHouseInventorySummary(request: MegaHouseInventoryRequest = {}): Promise<MegaHouseInventorySummary> {
    return summarizeMegaHouseInventory(await this.getHouseInventoryDecrypted(request));
  }

  /** Official product data-point catalog request (`{code: productCode}`). */
  public async getProductDataPointsDecrypted(productCode: string): Promise<unknown> {
    if (!productCode || productCode.length > 64) throw new Error("productCode must be 1-64 characters");
    return this.callDecrypted("things", "/app/things/get_product_data_point", { code: productCode });
  }

}
