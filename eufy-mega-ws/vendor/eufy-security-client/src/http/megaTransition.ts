import { createHash } from "crypto";
import { createReadStream, createWriteStream, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";

import { HTTPApi } from "./api";
import { Device } from "./device";
import {
  summarizeGuestCameraInventory, summarizeHomeBaseCloudFailure, summarizeHomeBaseCloudInventory,
  type HomeBaseCloudQuery, type HomeBaseCloudQueryResult,
} from "./homebaseCloudQuery";
import {
  checkGuestS380ParentDescriptor,
  checkGuestS380ParentName,
  summarizeGuestS380DescriptorFailure,
  type GuestS380DescriptorFailure,
} from "./guestS380ParentIdentity";
import { MegaHTTPApi, buildObservedMegaProductCatalogs, megaLoginHash, summarizeMegaHouseInventory } from "./megaApi";
import { rootMainLogger } from "../logging";
import type { HTTPApiPersistentData, LoginOptions } from "./interfaces";
import type { EufySecurityConfig, EufySecurityPersistentData } from "../interfaces";
import type { DeviceListResponse } from "./models";
import { DeviceType, ResponseErrorCode, StorageType } from "./types";
import { ensureError } from "../error";
import { getError } from "../utils";
import { formatCapabilitySummary } from "./cloudCapabilities";
import { describeOtaReply, readOtaRecordList, summarizeE10OtaRecords } from "./otaDiagnostics";
import { GuestDiscoveryProfile } from "./guestProfile";
import { observeGuestSavedPush, type GuestPushLiveness } from "./guestSavedPushProbe";
import { setTimeout as wait } from "node:timers/promises";
import type { GuestCatalogMinute, GuestPushProbeOptions } from "./guestProfile";
import { probeGuestS380Catalog } from "./guestS380Catalog";
import {
  archiveGuestSavedMedia, isNewGuestSavedEvent, readGuestSavedPicture,
  type CompletedGuestMedia, type GuestSavedPicture,
} from "./guestSavedMedia";

/**
 * Everything specific to the transitional v6 "eufy_mega" backend lives in this single file so it can
 * be removed in one block once a native v6 data layer (the new library) takes over.
 *
 * {@link MegaTransition} is the connect coordinator: v6-first login, legacy as best-effort
 * afterwards, the app-ready signal fired exactly once at the end. It owns all the v6 state (mega
 * client, pending challenge, serialisation) and talks to {@link EufySecurity} only through the
 * narrow {@link MegaTransitionHost} surface, so neither file leaks the other's internals.
 *
 * Mega is used for login, FCM registration, native inventory augmentation, product data-point
 * catalogs, per-device descriptors and read-only OTA discovery. The mature data layer still uses
 * the legacy transport for properties and commands that Mega does not yet describe completely.
 *
 * Nothing here modifies {@link MegaHTTPApi}: this layer only consumes its public API.
 */

/** The result of one v6 login attempt. */
export type MegaLoginResult = "ok" | "tfa_required" | "captcha_required" | "locked" | "failed";

/** Which backend a submitted 2FA code / captcha must be routed to. */
export type ChallengeSource = "mega" | "legacy";

interface NativeMegaDevice extends Record<string, unknown> {
  device_sn?: unknown;
  device_name?: unknown;
  device_model?: unknown;
  device_new_pn?: unknown;
  category?: unknown;
  device_id?: unknown;
  main_sw_version?: unknown;
  main_hw_version?: unknown;
  software_version?: unknown;
  hardware_version?: unknown;
  status?: unknown;
  device_type?: unknown;
}

interface NativeMegaInventory extends Record<string, unknown> {
  devices?: NativeMegaDevice[];
  groups?: unknown[];
}

export interface NativeMegaDashboardCover {
  path: string;
  time: number;
}

export interface MegaProductCatalogSummary {
  /** Distinct connected products for which a catalog was requested. */
  attempted: number;
  /** Actual HTTP catalog requests, including bounded model/new-PN aliases. */
  requests: number;
  available: number;
  empty: number;
  failed: number;
  dataPoints: number;
  synthesized: number;
  observedDataPoints: number;
  knownDataPoints: number;
  classifiedDataPoints: number;
  unknownDataPoints: number;
  /** Populated official plus observed read-only catalogs. */
  effectiveAvailable: number;
  effectiveDataPoints: number;
}

const safeString = (value: unknown, fallback = ""): string =>
  typeof value === "string" && value.length <= 256 ? value : fallback;

export const extractNativeMegaDashboardCovers = (
  devices: NativeMegaDevice[]
): Map<string, NativeMegaDashboardCover> => {
  const covers = new Map<string, NativeMegaDashboardCover>();

  for (const device of devices) {
    const serial = safeString(
      device.device_sn ?? device.deviceSn ?? device.serial_number ?? device.serialNumber
    );
    if (!serial) continue;
    const cover = HTTPApi.selectDashboardCoverDeep(device);
    if (cover) covers.set(serial, cover);
  }
  return covers;
};

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** Resolve an exact named array through the response wrappers used by different Mega modules. */
const findMegaArrayOrUndefined = (value: unknown, key: string, depth = 0): unknown[] | undefined => {
  if (depth > 4 || !value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record[key])) return record[key] as unknown[];
  let empty: unknown[] | undefined;
  for (const wrapper of ["data", "result", "payload"]) {
    const found = findMegaArrayOrUndefined(record[wrapper], key, depth + 1);
    if (found?.length) return found;
    if (found) empty = found;
  }
  return empty;
};

export const findMegaArray = (value: unknown, key: string): unknown[] =>
  findMegaArrayOrUndefined(value, key) ?? [];

const romRecords = (value: unknown): Record<string, unknown>[] =>
  (readOtaRecordList(value) ?? []).map(recordOf);

const firmwareHostAllowed = (hostname: string): boolean =>
  ["eufy.com", "eufylife.com", "anker.com", "amazonaws.com", "amazonaws.com.cn", "cloudfront.net"].some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
  );

const firmwareHashes = async (file: string): Promise<{ md5: string; sha256: string }> => {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    md5.update(chunk);
    sha256.update(chunk);
  }
  return { md5: md5.digest("hex"), sha256: sha256.digest("hex") };
};

/**
 * Translate only explicitly supported native-only products into the legacy-shaped in-memory model.
 * Unknown Mega products stay diagnostic-only until their semantics are verified. Parameter values,
 * broker details, account/member data, P2P material and network addresses are never copied.
 */
export const translateNativeMegaDevice = (device: NativeMegaDevice): DeviceListResponse | undefined => {
  const model = safeString(device.device_model ?? device.device_new_pn);
  const serial = safeString(device.device_sn);
  if (model !== "T87A0" || device.category !== "eufy_mega" || serial.length === 0) return undefined;

  return nativeReadOnlyDevice(device, serial, model, DeviceType.SMART_DISPLAY_E10, "eufy Smart Display E10");
};

const nativeReadOnlyDevice = (
  device: NativeMegaDevice,
  serial: string,
  model: string,
  type: DeviceType,
  fallbackName: string,
): DeviceListResponse => {
  return {
    device_id: typeof device.device_id === "number" ? device.device_id : 0,
    is_init_complete: false,
    device_sn: serial,
    device_name: safeString(device.device_name, fallbackName),
    device_model: model,
    time_zone: "",
    device_type: type,
    device_channel: 0,
    station_sn: "",
    schedule: "",
    schedulex: "",
    wifi_mac: "",
    sub1g_mac: "",
    main_sw_version: safeString(device.main_sw_version ?? device.software_version),
    main_hw_version: safeString(device.main_hw_version ?? device.hardware_version),
    sec_sw_version: "",
    sec_hw_version: "",
    sector_id: 0,
    event_num: 0,
    wifi_ssid: "",
    ip_addr: "",
    volume: "",
    main_sw_time: 0,
    sec_sw_time: 0,
    bind_time: 0,
    bt_mac: "",
    cover_path: "",
    cover_time: 0,
    local_ip: "",
    language: "",
    sku_number: model,
    lot_number: "",
    cpu_id: "",
    create_time: 0,
    update_time: 0,
    status: typeof device.status === "number" ? device.status : 1,
    svr_domain: "",
    svr_port: 0,
    station_conn: {
      station_sn: "",
      station_name: "",
      station_model: "",
      main_sw_version: "",
      main_hw_version: "",
      p2p_did: "",
      push_did: "",
      ndt_did: "",
      p2p_conn: "",
      app_conn: "",
      binded: false,
      setup_code: "",
      setup_id: "",
      bt_mac: "",
      wifi_mac: "",
      dsk_key: "",
      expiration: 0,
    },
    family_num: 0,
    member: {} as DeviceListResponse["member"],
    permission: {},
    params: [],
    pir_total: 0,
    pir_none: 0,
    pir_missing: 0,
    week_pir_total: 0,
    week_pir_none: 0,
    month_pir_total: 0,
    month_pir_none: 0,
    charging_days: 0,
    charing_total: 0,
    charging_reserve: 0,
    charging_missing: 0,
    battery_usage_last_week: 0,
    virtual_version: "",
    relate_devices: [],
    baiamonte_native_source: "mega",
    baiamonte_read_only: true,
    // Device's legacy raw boolean converter consumes cloud values as strings.
    baiamonte_connected: "true",
  };
};

export const isSharedCloudCover = (path: string): boolean => {
  try {
    const url = new URL(path);
    return url.protocol === "https:" && !url.username && !url.password && firmwareHostAllowed(url.hostname);
  } catch {
    return false;
  }
};

/**
 * Station membership and category are read only when a Guest station session can follow:
 * the date catalog, the one-shot saved download, or the continuous saved-media archive.
 */
export function guestStationDescriptorsNeeded(catalogMinute: unknown,
                                              savedPushProbe?: Pick<GuestPushProbeOptions, "claimSavedDownload" | "archiveSavedMedia">): boolean {
  return Boolean(catalogMinute || savedPushProbe?.claimSavedDownload || savedPushProbe?.archiveSavedMedia);
}

/** Fixed reasons a Guest saved download cannot start. No identifiers or values. */
export function guestSavedDownloadBlockers(gates: {
  downloadMode: boolean; inventoryTruncated: boolean; routeSelected: boolean; stationMembers: number;
  guestMembers: number; conflictingMembers: boolean; conflictingRoutes: boolean; selectors: number; categories: number;
}): string[] {
  return [
    ...(!gates.downloadMode ? ["download_mode_unavailable"] : []),
    ...(gates.inventoryTruncated ? ["inventory_truncated"] : []),
    ...(!gates.routeSelected ? ["station_route_missing"] : []),
    ...(!gates.stationMembers ? ["station_membership_not_read"] : !gates.guestMembers ? ["guest_member_missing"] : []),
    ...(gates.conflictingMembers ? ["conflicting_members"] : []),
    ...(gates.conflictingRoutes ? ["conflicting_routes"] : []),
    ...(gates.selectors !== 1 ? [gates.selectors ? "multiple_cipher_selectors" : "cipher_selector_missing"] : []),
    ...(gates.categories > 1 ? ["multiple_categories"] : []),
  ];
}

export function latestSharedLocalEvent(value: unknown, serial: string, now: number): {
  count: number; cover?: NativeMegaDashboardCover; clipLocator?: "vendor_https" | "local_reference";
  received: number; exact: number; local: number; arrayFound: boolean;
} {
  const records = findMegaArrayOrUndefined(value, "event_infos");
  const ownRows = (records ?? []).slice(0, 40).map(recordOf).filter(row => row.device_sn === serial);
  const localRows = ownRows.filter(row =>
    row.storage_type === StorageType.LOCAL || row.storage_type === StorageType.LOCAL_AND_CLOUD
    || row.storage_type === String(StorageType.LOCAL) || row.storage_type === String(StorageType.LOCAL_AND_CLOUD)
  );
  const dated = localRows.flatMap(row => {
    const time = typeof row.start_time === "string" && /^\d{10}$/.test(row.start_time)
      ? Number(row.start_time) : row.start_time;
    return typeof time === "number" && Number.isSafeInteger(time) && time >= now - 7 * 86400 && time <= now
      ? [{ row, time }] : [];
  });
  const summary = { count: dated.length, received: records?.length ?? 0, exact: ownRows.length,
    local: localRows.length, arrayFound: records !== undefined };
  const latest = dated.sort((a, b) => b.time - a.time)[0];
  if (!latest) return summary;
  const { row: event, time } = latest;
  const url = HTTPApi.selectDashboardCoverDeep(event)?.path ?? safeString(event.thumb_path);
  const clipLocator = isSharedCloudCover(safeString(event.cloud_path))
    ? "vendor_https"
    : safeString(event.storage_path) || safeString(event.hevc_storage_path)
      ? "local_reference" : undefined;
  return {
    ...summary,
    ...(isSharedCloudCover(url) ? { cover: { path: url, time } } : {}),
    ...(clipLocator ? { clipLocator } : {}),
  };
}

/** A current-only guest camera exposes inventory and saved evidence, never a device session. */
export const translateSharedGuestCamera = (
  device: NativeMegaDevice,
  discoveredHome: string,
): DeviceListResponse | undefined => {
  const model = safeString(device.device_model ?? device.device_new_pn);
  const serial = safeString(device.device_sn);
  const type = device.device_type;
  if (!/^T[A-Z0-9]{4,7}$/.test(model) || !/^[A-Z0-9]{8,32}$/.test(serial) ||
      !Number.isInteger(type) || !Device.isCamera(type as DeviceType) ||
      recordOf(device.member).member_type !== 0) return undefined;
  const cover = HTTPApi.selectDashboardCoverDeep(device);
  // Only a vendor-hosted image URL can be read without a camera or station connection.
  const image = cover && isSharedCloudCover(cover.path) ? cover : undefined;
  return {
    ...nativeReadOnlyDevice(device, serial, model, type as DeviceType, "Shared Eufy camera"),
    baiamonte_native_source: "mega-guest",
    baiamonte_connected: undefined,
    house_id: discoveredHome || undefined,
    cover_path: image?.path ?? "",
    cover_time: image?.time ?? 0,
  };
};

/**
 * The narrow surface {@link MegaTransition} needs from {@link EufySecurity}. It is satisfied with a
 * small closure object (not `this`) so neither side has to expose private members nor import the
 * other — keeping the transition layer self-contained and removable.
 */
export interface MegaTransitionHost {
  readonly config: EufySecurityConfig;
  readonly persistentData: EufySecurityPersistentData;
  /** The live (legacy) transport, set once by {@link MegaTransition.createTransport}. */
  readonly api: HTTPApi;
  writePersistentData(): void;
  publishGuestSavedPicture?(camera: string, picture: GuestSavedPicture): void;
  /** Re-emit the 2FA prompt to the consumer (ws / plugin). */
  emitTfaRequest(): void;
  /** Re-emit the captcha prompt to the consumer (ws / plugin). */
  emitCaptchaRequest(id: string, captcha: string): void;
  /** The original upstream `connect()` (login + trust device), unchanged. */
  legacyConnect(options?: LoginOptions): Promise<void>;
  /** Signal the app as connected (refresh + push + mqtt). Fired once at the end of the sequence. */
  onAPIConnect(): Promise<void>;
  onConnectionError(error: Error): void;
}

/**
 * Coordinates the v6-first login sequence. The v6 "eufy_mega" backend is the primary login (it
 * carries push and is where the account is heading); the legacy login runs afterwards as
 * best-effort and never blocks. Each backend has its OWN 2FA email + captcha; whichever asks
 * records itself in {@link pendingChallenge} so the code/captcha from the next connect() is routed
 * to the backend that asked for it. The app-ready signal fires ONCE, at the very end, and only if a
 * login succeeded.
 */
export class MegaTransition {
  private guestPushProbeAttempted = false;
  private guestDateProbeAttempted = false;
  private guestClassicVideoProbeAttempted = false;
  private guestRegionalHistoryProbeAttempted = false;
  private guestS380DescriptorChecked = false;
  private homeBaseCloudQueryRunning = false;
  private guestHomeBaseCloudScope?: {
    client: MegaHTTPApi;
    stationSerial: string;
    cameraSerial: string;
    channel: number;
    houseId: string;
  };
  private guestPushProbe?: {
    binding: string; camera: string; station: string; channel: number; abort: AbortController;
    cover?: NativeMegaDashboardCover;
    continuous?: true;
    archiveSavedMedia?: true;
    savedDownloadAccount?: "selector";
  };
  private readonly host: MegaTransitionHost;
  private readonly guestProfile?: GuestDiscoveryProfile;
  private megaApi?: MegaHTTPApi;
  /**
   * Which backend a submitted 2FA code / captcha must be routed to. Set when WE emit the challenge,
   * so the next connect({verifyCode|captcha}) goes to the backend that asked for it — no guessing.
   * `undefined` = no challenge outstanding (start a fresh sequence).
   */
  private pendingChallenge?: ChallengeSource;
  /** Whether the v6 login succeeded this sequence (gates signalling the app as connected). */
  private megaLoggedIn = false;
  /** A native inventory diagnostic is bounded to one attempt per process. */
  private inventoryDiagnosticAttempted = false;
  private nativeInventory?: NativeMegaInventory;
  private nativeInventoryInProgress?: Promise<NativeMegaInventory>;
  private nativeDeviceRelations?: unknown;
  private nativeDeviceDetails?: unknown;
  private nativeRomVersions?: unknown;
  private productCatalogRefresh?: Promise<void>;
  private readonly productDataPointCatalogs = new Map<string, unknown>();
  /** Serialises connect(): concurrent calls await the in-flight one instead of racing the sequence. */
  private connectInProgress?: Promise<void>;

  constructor(host: MegaTransitionHost) {
    this.host = host;
    const guestOptions = process.env.BAIAMONTE_GUEST_PROFILE_OPTIONS;
    const { persistentDir, username } = host.config;
    if (guestOptions && persistentDir && username) {
      this.guestProfile = new GuestDiscoveryProfile(guestOptions, persistentDir, username);
    }
    rootMainLogger.info(`Baiamonte cloud policy: hybrid ${formatCapabilitySummary()}`);
    rootMainLogger.warn(
      "Baiamonte migration status: Mega augments supported native-only devices and catalogs; legacy remains required for the main inventory/properties/commands"
    );
  }

  private writeMegaStatus(status: Record<string, unknown>): void {
    const persistentDir = this.host.config.persistentDir;
    if (!persistentDir) return;
    const file = path.join(persistentDir, "baiamonte-mega-status.json");
    const temporary = `${file}.tmp`;
    try {
      writeFileSync(
        temporary,
        JSON.stringify({ updatedAt: new Date().toISOString(), megaAuthenticated: this.megaLoggedIn, ...status }),
        { mode: 0o600 }
      );
      renameSync(temporary, file);
    } catch (err) {
      rootMainLogger.debug("Unable to write redacted Baiamonte Mega status", {
        error: getError(ensureError(err)),
      });
    }
  }

  private async saveE10Firmware(records: Record<string, unknown>[]): Promise<Record<string, unknown>> {
    if (!this.host.config.firmwareResearch || !this.host.config.firmwareResearchDir)
      return { enabled: false, packageAvailable: false };
    const record = records.find((item) =>
      safeString(item.device_type).toUpperCase().startsWith("T87A0") &&
      safeString(recordOf(item.full_package).file_path).length > 0
    );
    const fullPackage = recordOf(record?.full_package);
    const source = safeString(fullPackage.file_path);
    if (!record || !source) return { enabled: true, packageAvailable: false };

    const sourceUrl = new URL(source);
    if (sourceUrl.protocol !== "https:" || !firmwareHostAllowed(sourceUrl.hostname))
      throw new Error("firmware package host is not allowlisted");
    const expectedSize = typeof fullPackage.file_size === "number" ? fullPackage.file_size : 0;
    const expectedMd5 = safeString(fullPackage.file_md5).toLowerCase();
    const version = safeString(record.rom_version_name, "unknown").replace(/[^A-Za-z0-9_.-]/g, "_");
    const sourceName = safeString(fullPackage.file_name) || path.basename(sourceUrl.pathname) || "firmware.bin";
    const extension =
      path
        .extname(sourceName)
        .replace(/[^A-Za-z0-9.]/g, "")
        .slice(0, 12) || ".bin";
    const directory = path.join(this.host.config.firmwareResearchDir, "T87A0");
    const destination = path.join(directory, `T87A0-${version}${extension}`);
    const temporary = `${destination}.part`;
    const maxBytes = 2 * 1024 * 1024 * 1024;
    mkdirSync(directory, { recursive: true, mode: 0o700 });

    try {
      const existing = statSync(destination);
      if (existing.isFile() && existing.size > 0 && existing.size <= maxBytes &&
          (expectedSize <= 0 || existing.size === expectedSize) &&
          /^[a-f0-9]{32}$/.test(expectedMd5)) {
        const hashes = await firmwareHashes(destination);
        if (hashes.md5 === expectedMd5) {
          return {
            enabled: true, packageAvailable: true, downloaded: true, version, bytes: existing.size,
            sha256: hashes.sha256, vendorSizeVerified: expectedSize > 0, vendorMd5Verified: true,
          };
        }
      }
    } catch {
      // Download below.
    }

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes <= maxBytes ? undefined : new Error("firmware package exceeds 2 GiB"), chunk);
      },
    });
    try {
      const response = await fetch(sourceUrl, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
      const finalUrl = new URL(response.url);
      if (!response.ok || !response.body) throw new Error(`firmware download failed with HTTP ${response.status}`);
      if (finalUrl.protocol !== "https:" || !firmwareHostAllowed(finalUrl.hostname))
        throw new Error("firmware redirect host is not allowlisted");
      await pipeline(
        Readable.fromWeb(response.body as import("stream/web").ReadableStream),
        limiter,
        createWriteStream(temporary, { mode: 0o600 })
      );
      if (bytes === 0 || (expectedSize > 0 && bytes !== expectedSize)) throw new Error("firmware size verification failed");
      const hashes = await firmwareHashes(temporary);
      const vendorMd5Verified = /^[a-f0-9]{32}$/.test(expectedMd5);
      if (vendorMd5Verified && hashes.md5 !== expectedMd5) throw new Error("firmware MD5 verification failed");
      renameSync(temporary, destination);
      const verification = { version, bytes, sha256: hashes.sha256, vendorSizeVerified: expectedSize > 0, vendorMd5Verified };
      rootMainLogger.info("E10 research firmware saved", verification);
      return { enabled: true, packageAvailable: true, downloaded: true, ...verification };
    } catch (err) {
      try {
        unlinkSync(temporary);
      } catch {
        // No partial file to remove.
      }
      throw err;
    }
  }

  /** Record that the LEGACY login asked for a code/captcha (called from the host's api-event hooks). */
  public recordLegacyChallenge(): void {
    this.pendingChallenge = "legacy";
  }

  /**
   * Build the live transport. Today this is just the upstream legacy {@link HTTPApi}; the v6 mega
   * client is created lazily on demand (login / push) via {@link getMegaApi}. Kept as a single
   * factory so the transport can be swapped here if v6 ever needs to drive data requests too.
   */
  public async createTransport(persistentHttpApi: HTTPApiPersistentData | undefined): Promise<HTTPApi> {
    const transport = await HTTPApi.initialize(
      this.host.config.country!,
      this.host.config.username!,
      this.host.config.password!,
      persistentHttpApi
    );
    transport.setNativeCipherProvider(async (ids, userID, stationSN, requiredKey) => {
      const mega = await this.getMegaApi();
      if (!mega.hasValidSession()) return {};
      return mega.getSecurityCiphers(ids, userID, stationSN, requiredKey);
    });
    transport.setNativeRtcProvider(async (stationSN) => {
      if (!this.megaLoggedIn) return undefined;
      const device = (await this.loadNativeInventory()).devices?.find(item => item.device_sn === stationSN);
      if (!device) return undefined;
      return { p2p_did: device.p2p_did, p2p_license: device.p2p_license,
        signaling_servers: device.signaling_servers, main_sw_version: device.main_sw_version ?? device.software_version,
        webrtc_sdk_version: device.webrtc_sdk_version };
    });
    return transport;
  }

  private async runInventoryDiagnostic(): Promise<void> {
    if (!this.host.config.megaInventoryDiagnostics || this.inventoryDiagnosticAttempted) return;
    this.inventoryDiagnosticAttempted = true;
    try {
      const summary = summarizeMegaHouseInventory(await this.loadNativeInventory());
      rootMainLogger.info("v6 inventory diagnostic (identifiers redacted)", summary);
    } catch (err) {
      rootMainLogger.warn("v6 inventory diagnostic unavailable; legacy inventory remains active", {
        error: getError(ensureError(err)),
      });
    }
  }

  private async loadNativeInventory(): Promise<NativeMegaInventory> {
    if (this.nativeInventory) return this.nativeInventory;
    if (!this.nativeInventoryInProgress) {
      this.nativeInventoryInProgress = (async () => {
        const value = (await (await this.getMegaApi()).getHouseInventoryDecrypted()) as NativeMegaInventory;
        const inventory: NativeMegaInventory = {
          devices: Array.isArray(value?.devices) ? value.devices : [],
          groups: Array.isArray(value?.groups) ? value.groups : [],
        };
        this.nativeInventory = inventory;
        return inventory;
      })().finally(() => {
        this.nativeInventoryInProgress = undefined;
      });
    }
    return this.nativeInventoryInProgress;
  }

  /** Native-only products currently safe to expose to the legacy-shaped websocket model. */
  public async getSupportedNativeDevices(): Promise<DeviceListResponse[]> {
    if (!this.megaLoggedIn) return [];
    try {
      const inventory = await this.loadNativeInventory();
      return (inventory.devices ?? [])
        .map(translateNativeMegaDevice)
        .filter((device): device is DeviceListResponse => device !== undefined);
    } catch (err) {
      rootMainLogger.warn("v6 native inventory augmentation unavailable; legacy inventory remains active", {
        error: getError(ensureError(err)),
      });
      return [];
    }
  }

  public async queryHomeBaseCloud(request: HomeBaseCloudQuery): Promise<HomeBaseCloudQueryResult> {
    if (this.homeBaseCloudQueryRunning) return { status: "busy" };
    const guest = request.profile === "guest" ? this.guestHomeBaseCloudScope : undefined;
    if ((request.profile === "guest" || request.query === "guest_camera_inventory") && !guest) return { status: "scope_missing" };
    const stationSerial = guest?.stationSerial ?? request.stationSerial;
    const client = guest?.client ?? (this.megaLoggedIn ? this.megaApi : undefined);
    if (!stationSerial || !client?.hasValidSession()) return { status: "not_ready" };
    this.homeBaseCloudQueryRunning = true;
    try {
      const data = await client.queryHomeBaseCloudInventory(request.query, guest?.houseId ?? "", request.category === "eufy_home");
      if (!client.hasValidSession() || (guest && guest !== this.guestHomeBaseCloudScope)) return { status: "scope_missing" };
      const wrapped = recordOf(data).data;
      if (request.query === "guest_camera_inventory") {
        if (!guest) return { status: "scope_missing" };
        const rows = Array.isArray(data) ? data : Array.isArray(wrapped) ? wrapped : findMegaArrayOrUndefined(data, "devices");
        return summarizeGuestCameraInventory(rows, guest.cameraSerial, guest.stationSerial, guest.channel);
      }
      const rows = request.query === "hub_inventory"
        ? (Array.isArray(data) ? data : Array.isArray(wrapped) ? wrapped : findMegaArrayOrUndefined(data, "stations"))
        : findMegaArrayOrUndefined(data, "devices");
      return summarizeHomeBaseCloudInventory(rows, request, stationSerial);
    } catch (error) {
      return summarizeHomeBaseCloudFailure(error, client.hasValidSession());
    } finally {
      this.homeBaseCloudQueryRunning = false;
    }
  }

  public clearGuestHomeBaseCloudScope(): void {
    this.guestHomeBaseCloudScope = undefined;
  }

  public async getArchivedGuestPicture(camera: string): Promise<GuestSavedPicture | undefined> {
    const active = this.guestPushProbe;
    const scope = this.guestHomeBaseCloudScope;
    const root = process.env.BAIAMONTE_GUEST_ARCHIVE_DIR;
    if (!root || !active?.archiveSavedMedia || active.camera !== camera || active.abort.signal.aborted ||
        scope?.cameraSerial !== camera || scope.stationSerial !== active.station || scope.channel !== active.channel ||
        !scope.client.hasValidSession()) return undefined;
    const picture = await readGuestSavedPicture(root, active.binding, active.camera);
    if (active === this.guestPushProbe && !active.abort.signal.aborted && scope.client.hasValidSession()) return picture;
    return undefined;
  }

  public async getSharedGuestCameras(): Promise<DeviceListResponse[]> {
    const primary = this.megaLoggedIn
      ? await this.getMegaApi().then(mega => this.readSharedGuestCameras(mega)).catch(() => []) : [];
    this.guestHomeBaseCloudScope = undefined;
    const profile = await this.guestProfile?.getClient();
    if (this.guestPushProbe && (this.guestPushProbe.binding !== profile?.savedPushProbe?.binding ||
        this.guestPushProbe.continuous !== profile?.savedPushProbe?.continuous ||
        this.guestPushProbe.archiveSavedMedia !== profile?.savedPushProbe?.archiveSavedMedia ||
        this.guestPushProbe.savedDownloadAccount !== profile?.savedPushProbe?.savedDownloadAccount)) this.closeGuestPushProbe();
    if (!profile) return primary;
    const regionalParent: { serial?: string } | undefined = profile.regionalHistoryProbe ? {} : undefined;
    const guests = await this.readSharedGuestCameras(
      profile.client, profile.camera, profile.savedPushProbe, profile.catalogMinute, regionalParent, profile.expectedS380Name,
    );
    if (guests.length !== 1) {
      this.closeGuestPushProbe();
      rootMainLogger.info("Separate Guest camera discovery", { status: guests.length ? "ambiguous" : "not_returned" });
      return primary;
    }
    const guest = {
      ...guests[0], baiamonte_separate_guest_profile: true,
      cover_path: "", cover_time: 0,
    };
    rootMainLogger.info("Separate Guest camera discovery", { status: "discovered" });
    if (profile.savedPushProbe) {
      const active = this.guestPushProbe;
      const cover = active?.cover;
      if (active?.camera === guest.device_sn && cover && profile.client.hasValidSession()) {
        guest.cover_path = cover.path;
        guest.cover_time = cover.time;
      }
      return [...primary, guest];
    }
    if (profile.catalogMinute) return [...primary, guest];
    if (profile.classicVideoProbe) {
      if (!this.guestClassicVideoProbeAttempted) {
        this.guestClassicVideoProbeAttempted = true;
        try {
          const { rows, ...outcome } = await profile.client.probeGuestClassicVideoEvents(guest.device_sn, guest.house_id);
          const { count, exact, local, received, arrayFound, cover, clipLocator } = latestSharedLocalEvent({ event_infos: rows }, guest.device_sn, Math.trunc(Date.now() / 1000));
          rootMainLogger.info("Separate Guest classic video history", {
            ...outcome, received, arrayFound, count, exact, local, hasStill: Boolean(cover), clipLocator: clipLocator ?? "none",
          });
        } catch {
          rootMainLogger.info("Separate Guest classic video history", { outcome: "unavailable" });
        }
      }
      return [...primary, guest];
    }
    if (this.guestRegionalHistoryProbeAttempted) return [...primary, guest];
    if (profile.regionalHistoryProbe) {
      this.guestRegionalHistoryProbeAttempted = true;
      if (!regionalParent?.serial) {
        rootMainLogger.info("Separate Guest saved-event history", {
          probe: true, status: "unavailable", route: "app_event_list", outcome: "parent_unverified",
        });
        return [...primary, guest];
      }
    }
    try {
      const raw = profile.regionalHistoryProbe
        ? await profile.client.getGuestLocalEventHistory(guest.device_sn, guest.house_id, true, regionalParent?.serial)
        : await profile.client.getGuestLocalEventHistory(guest.device_sn, guest.house_id);
      const { cover, clipLocator, ...counts } = latestSharedLocalEvent(raw, guest.device_sn, Math.trunc(Date.now() / 1000));
      rootMainLogger.info("Separate Guest saved-event history", {
        ...(profile.regionalHistoryProbe ? { probe: true, stationScoped: true } : {}),
        status: "read", route: "app_event_list", ...counts, homeScoped: !!guest.house_id, hasStill: !!cover, clipLocator: clipLocator ?? "none",
      });
      if (cover && !profile.regionalHistoryProbe) {
        guest.cover_path = cover.path;
        guest.cover_time = cover.time;
      }
    } catch {
      rootMainLogger.info("Separate Guest saved-event history", {
        ...(profile.regionalHistoryProbe ? { probe: true, stationScoped: true } : {}),
        status: "unavailable", route: "app_event_list", homeScoped: Boolean(guest.house_id),
      });
    }
    return [...primary, guest];
  }

  public closeGuestPushProbe(): void {
    this.guestPushProbe?.abort.abort();
    this.guestPushProbe = undefined;
  }

  private async readSharedGuestCameras(mega: MegaHTTPApi, camera?: string, savedPushProbe?: GuestPushProbeOptions,
                                       catalogMinute?: GuestCatalogMinute,
                                       regionalParent?: { serial?: string }, expectedS380Name?: string): Promise<DeviceListResponse[]> {
    const rows = new Map<string, DeviceListResponse>();
    let pushScopeVerified = false;
    const guestInventory = new Map<string, { parents: Set<string>; homes: Set<string> }>();
    const conflictingCameraRoles = new Set<string>();
    let guestInventoryTruncated = false;
    const reportedParents = new Set<string>();
    const reportedHomes = new Set<string>();
    const reportedChannels = new Set<number>();
    const inventoryDevices: {
      serial: string;
      home?: string;
      type?: number;
      p2pDid: string;
      route: string;
      name: string;
      perHome: boolean;
      category?: string;
      stationMembers?: Record<string, unknown>[];
    }[] = [];
    const houseLinks: { entries: unknown[]; scope?: string }[] = [];
    const recordParents = (row: Record<string, unknown>, parents = reportedParents): void => {
      for (const parent of [row.parent_sn, row.station_sn]) {
        if (typeof parent === "string" && /^[A-Z0-9]{8,32}$/.test(parent)) parents.add(parent);
      }
    };
    let unavailable = 0;
    const counts = () => ({ attempts: 0, unavailable: 0, unexpectedEnvelope: 0, rows: 0, nested: 0, scopeMismatch: 0,
      guest: 0, missingRole: 0, otherRole: 0, conflictingRole: 0, invalidCamera: 0, accepted: 0 });
    const sources = { homeDefault: counts(), homeScoped: counts(), sharedRelations: counts(), webInventory: counts() };
    const homeId = (value: unknown): string | undefined =>
      typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
    const scopes = new Set<string>();
    try {
      const homes = await mega.getSharedHomeScopesDecrypted();
      for (const entry of findMegaArray(homes, "house_infos")) {
        const id = homeId(recordOf(entry).house_id);
        if (id) scopes.add(id);
      }
    } catch {
      unavailable++;
    }
    const read = async (source: keyof typeof sources, query: () => Promise<unknown>, scope?: string): Promise<void> => {
      const stats = sources[source];
      stats.attempts++;
      try {
        const raw = await query();
        if (camera !== undefined && (source === "homeDefault" || source === "homeScoped")) {
          const ecology = findMegaArrayOrUndefined(raw, "ecology_devices");
          if (ecology) houseLinks.push({ entries: ecology.slice(0, 2048), scope });
        }
        const entries = source === "webInventory" && Array.isArray(raw)
          ? raw : findMegaArrayOrUndefined(raw, "devices");
        if (!entries) { stats.unexpectedEnvelope++; return; }
        stats.rows += entries.length;
        if (entries.length > 2048) guestInventoryTruncated = true;
        for (const entry of entries.slice(0, 2048)) {
          const outer = recordOf(entry);
          const row = source === "sharedRelations" ? recordOf(outer.device) : outer;
          const homes = [homeId(row.house_id), homeId(outer.house_id)].filter(id => id !== undefined);
          const statedHome = homes[0];
          const matchesCamera = !camera || safeString(row.device_name).trim().toLowerCase() === camera;
          if (matchesCamera && row !== outer && Object.keys(row).length) stats.nested++;
          if (homes.some(id => id !== statedHome) || (scope && statedHome && statedHome !== scope)) {
            if (matchesCamera) stats.scopeMismatch++;
            continue;
          }
          if (camera !== undefined && typeof row.device_sn === "string" && /^[A-Z0-9]{8,32}$/.test(row.device_sn)) {
            inventoryDevices.push({
              serial: row.device_sn,
              home: scope ?? statedHome,
              type: typeof row.device_type === "number" ? row.device_type : undefined,
              p2pDid: safeString(row.p2p_did).trim(),
              name: safeString(row.device_name),
              perHome: source === "homeScoped",
              route: [row.app_conn, row.p2p_conn].flatMap(value =>
                typeof value === "string" && value.length <= 4096 && value.trim() ? [value.trim()] : []
              )[0] ?? "",
              ...(guestStationDescriptorsNeeded(catalogMinute, savedPushProbe) ? {
                category: typeof row.category === "string" && /^eufy_[a-z_]{1,32}$/.test(row.category)
                  ? row.category : undefined,
                stationMembers: [recordOf(row.member), recordOf(outer.member)],
              } : {}),
            });
          }
          if (!matchesCamera && !catalogMinute) continue;
          const roles = [recordOf(row.member).member_type];
          if (row !== outer) roles.push(recordOf(outer.member).member_type);
          const explicit = roles.filter(role => role !== undefined);
          if (catalogMinute && explicit.some(role => role !== 0)) conflictingCameraRoles.add(safeString(row.device_sn));
          if (!explicit.length) { stats.missingRole++; continue; }
          if (explicit.some(role => role !== explicit[0])) { stats.conflictingRole++; continue; }
          if (explicit[0] !== 0) { stats.otherRole++; continue; }
          stats.guest++;
          const device = translateSharedGuestCamera({ ...row, member: { member_type: 0 } },
            scope ?? (statedHome && scopes.has(statedHome) ? statedHome : ""));
          if (!device) { stats.invalidCamera++; continue; }
          if (catalogMinute) {
            const entry = guestInventory.get(device.device_sn) ?? { parents: new Set<string>(), homes: new Set<string>() };
            recordParents(row, entry.parents);
            const reportedHome = scope ?? statedHome;
            if (reportedHome) entry.homes.add(reportedHome);
            guestInventory.set(device.device_sn, entry);
          }
          if (!matchesCamera) continue;
          if (camera !== undefined) {
            // The app's house inventory converts parent_sn to the device model's parentSn.
            recordParents(row);
            if (typeof row.device_channel === "number" && Number.isInteger(row.device_channel) &&
                row.device_channel >= 0 && row.device_channel < 255) reportedChannels.add(row.device_channel);
            const reportedHome = scope ?? statedHome;
            if (reportedHome) reportedHomes.add(reportedHome);
          }
          stats.accepted++;
          const existing = rows.get(device.device_sn);
          if (!existing || (!existing.house_id && device.house_id)) rows.set(device.device_sn, device);
        }
      } catch {
        unavailable++;
        stats.unavailable++;
      }
    };
    await read("homeDefault", () => mega.getSharedHomeInventoryDecrypted());
    // Bound concurrent portal requests without skipping discovered Homes on larger accounts.
    const ids = [...scopes];
    for (let i = 0; i < ids.length; i += 3) {
      await Promise.all(ids.slice(i, i + 3).map(id =>
        read("homeScoped", () => mega.getSharedHomeInventoryDecrypted(id), id)));
    }
    // The account-level relation list includes explicit device shares outside any Home.
    // Only the documented nested device row and an explicit, consistent guest role are admitted.
    await read("sharedRelations", () => mega.getDeviceRelationsDecrypted("", 7));
    if (camera === undefined) await read("webInventory", () => this.host.api.getPortalInventory());
    rootMainLogger.info("Shared Eufy Home discovery", { homes: ids.length, guests: rows.size, unavailable, sources });
    if (camera !== undefined && rows.size === 1) {
      const [device] = rows.values();
      let matchedRows = 0;
      // The app also joins ecology_devices to devices by exact serial. Use those
      // rows only as association evidence for the already-authorized camera.
      for (const { entries, scope } of houseLinks) {
        for (const entry of entries) {
          const row = recordOf(entry);
          if (row.device_sn !== device.device_sn) continue;
          const memberType = recordOf(row.member).member_type;
          if (memberType !== undefined && memberType !== 0) continue;
          const rowHome = homeId(row.house_id);
          if (reportedHomes.size > 1 || (rowHome && scope && rowHome !== scope) ||
              (rowHome && reportedHomes.size === 1 && !reportedHomes.has(rowHome)) ||
              (scope && reportedHomes.size === 1 && !reportedHomes.has(scope))) continue;
          matchedRows++;
          recordParents(row);
        }
      }
      const status = reportedParents.size > 1 ? "conflicting" :
        reportedParents.has(device.device_sn) ? "self" :
        reportedParents.size === 1 ? "reported" : "missing";
      // A relationship in account inventory does not authorize a station session.
      rootMainLogger.info("Separate Guest archive inventory join", { responses: houseLinks.length, matchedRows });
      rootMainLogger.info("Separate Guest archive parent metadata", { status });
      if (status === "reported" && reportedHomes.size <= 1) {
        const [parent] = reportedParents;
        const [home] = reportedHomes;
        const candidates = inventoryDevices.filter(row => row.serial === parent);
        const inScope = candidates.filter(row => !home || !row.home || row.home === home);
        const types = new Set(inScope.flatMap(row => row.type === undefined ? [] : [row.type]));
        const stationHomes = new Set(inScope.flatMap(row => row.home ? [row.home] : []));
        const station = !candidates.length ? "missing" :
          !inScope.length ? "scope_mismatch" :
          types.size > 1 || stationHomes.size > 1 ? "ambiguous" :
          !types.has(DeviceType.HB3) ? "type_unconfirmed" : "s380";
        // This value stays local to the Guest cloud probe. It does not grant a station session.
        if (regionalParent && station === "s380" && !guestInventoryTruncated) regionalParent.serial = parent;
        const routes = inScope.filter(row => row.type === DeviceType.HB3 && row.p2pDid && row.route);
        const selected = routes[0];
        const [channel] = reportedChannels;
        const stationMembers = inScope.flatMap(row => row.stationMembers ?? []);
        const guestMembers = stationMembers.filter(member => member.member_type === 0 &&
          mega.isAuthenticatedMember(member.member_user_id));
        const conflictingMembers = stationMembers.some(member => (member.member_type !== undefined && member.member_type !== 0) ||
          (member.member_user_id !== undefined && member.member_user_id !== "" &&
            !mega.isAuthenticatedMember(member.member_user_id)));
        const selectors = new Set(guestMembers.flatMap(member => typeof member.admin_user_id === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(member.admin_user_id) ? [member.admin_user_id] : []));
        const categories = new Set(routes.flatMap(row => row.category ? [row.category] : []));
        const conflictingRoutes = selected && routes.some(row => row.p2pDid !== selected.p2pDid || row.route !== selected.route);
        // Report metadata presence only. An inventory row grants no archive access.
        rootMainLogger.info("Separate Guest S380 archive inventory", {
          parentType: station,
          routeReported: station === "s380" && Boolean(selected),
          channel: reportedChannels.size > 1 ? "ambiguous" : reportedChannels.size ? "reported" : "missing",
        });
        if (station === "s380" && channel !== undefined && reportedChannels.size === 1 && !guestInventoryTruncated) {
          const [stationHome] = stationHomes;
          const candidateHome = home ?? stationHome ?? "";
          this.guestHomeBaseCloudScope = {
            client: mega, stationSerial: parent, cameraSerial: device.device_sn, channel,
            houseId: scopes.has(candidateHome) ? candidateHome : "",
          };
        }
        if (expectedS380Name) {
          const exactScope = station === "s380" && reportedChannels.size === 1 && !guestInventoryTruncated;
          const result = exactScope ? checkGuestS380ParentName(inScope, expectedS380Name) : "unverified";
          rootMainLogger.info("Separate Guest S380 parent identity", { result });
          if (exactScope && result === "unverified" && !this.guestS380DescriptorChecked) {
            this.guestS380DescriptorChecked = true;
            const [stationHome] = stationHomes;
            const expectedHome = home ?? stationHome ?? "";
            const scopedHome = scopes.has(expectedHome) ? expectedHome : "";
            const reportDescriptor = (value: string, failure?: GuestS380DescriptorFailure): void => {
              rootMainLogger.info("Separate Guest S380 parent descriptor", {
                result: value, scope: scopedHome ? "home" : "account", ...failure,
              });
            };
            // One Guest descriptor read even when the camera comes from the default inventory.
            // Keep it off the discovery and push-registration path.
            void mega.getDeviceDetailsDecrypted(scopedHome, 7, "eufy_home").then(details => {
              if (!mega.hasValidSession()) {
                reportDescriptor("unavailable", { reason: "session_invalid" });
                return;
              }
              const rows = findMegaArrayOrUndefined(details, "devices");
              if (!rows) {
                reportDescriptor("unavailable", { reason: "descriptor_array_missing" });
                return;
              }
              reportDescriptor(checkGuestS380ParentDescriptor(rows, parent, expectedHome, expectedS380Name));
            }).catch(error => {
              reportDescriptor("unavailable", summarizeGuestS380DescriptorFailure(error, mega.hasValidSession()));
            });
          }
        }
        if (catalogMinute && !this.guestDateProbeAttempted && station === "s380" && selected &&
            reportedChannels.size === 1 && channel >= 0 && channel <= 99) {
          this.guestDateProbeAttempted = true;
          // Associate only explicit Guest camera rows from this session, including exact ecology joins.
          for (const { entries, scope } of houseLinks) {
            for (const value of entries) {
              const row = recordOf(value);
              const entry = guestInventory.get(safeString(row.device_sn));
              const rowHome = homeId(row.house_id);
              const role = recordOf(row.member).member_type;
              if (!entry || entry.homes.size > 1 || (role !== undefined && role !== 0) ||
                  (rowHome && scope && rowHome !== scope) ||
                  (entry.homes.size && ((scope && !entry.homes.has(scope)) || (rowHome && !entry.homes.has(rowHome))))) continue;
              recordParents(row, entry.parents);
            }
          }
          const cameras: string[] = [];
          const partialHomeInventory = sources.homeScoped.unavailable !== 0 ||
            sources.homeScoped.unexpectedEnvelope !== 0;
          let scopeUnconfirmed = guestInventoryTruncated ||
            [sources.homeDefault, sources.sharedRelations].some(source =>
              source.unavailable !== 0 || source.unexpectedEnvelope !== 0);
          for (const [serial, entry] of guestInventory) {
            if (serial === device.device_sn) {
              cameras.push(serial);
            } else if (entry.parents.size === 1 && entry.parents.has(parent) && entry.homes.size <= 1 &&
                       (!home || !entry.homes.size || entry.homes.has(home))) {
              cameras.push(serial);
            } else if (entry.parents.has(parent) || (!entry.parents.size && (!home || !entry.homes.size || entry.homes.has(home)))) {
              scopeUnconfirmed = true;
            }
          }
          if (cameras.some(serial => conflictingCameraRoles.has(serial))) scopeUnconfirmed = true;
          if (scopeUnconfirmed || conflictingMembers || !guestMembers.length || selectors.size !== 1 || categories.size > 1 ||
              conflictingRoutes) {
            rootMainLogger.info("Separate Guest S380 date catalog", { outcome: "scope_unconfirmed", cameras: cameras.length });
          } else {
            void probeGuestS380Catalog(mega, {
              stationSerial: parent, cameraSerial: device.device_sn, channel, p2pDid: selected.p2pDid,
              cloudRoute: selected.route, category: [...categories][0], memberType: 0,
              memberUserId: guestMembers[0].member_user_id, cipherSelector: [...selectors][0],
            }, { ...catalogMinute, cameras: cameras.sort() }).then(({ key, catalog, vendorCode, catalogCommandCode }) => {
              rootMainLogger.info("Separate Guest S380 date catalog", {
                cloudResult: key, outcome: catalog, vendorCode, catalogCommandCode,
                cameras: cameras.length, partialHomeInventory,
              });
            }).catch(() => rootMainLogger.info("Separate Guest S380 date catalog", { outcome: "probe_failed" }));
          }
        }
        if (savedPushProbe && station === "s380" && reportedChannels.size === 1 && channel >= 0 && channel <= 99) {
          const active = this.guestPushProbe;
          if (active && (active.binding !== savedPushProbe.binding || active.camera !== device.device_sn ||
                         active.station !== parent || active.channel !== channel)) this.closeGuestPushProbe();
          pushScopeVerified = true;
          if (!this.guestPushProbeAttempted || (savedPushProbe.continuous && !this.guestPushProbe)) {
            this.guestPushProbeAttempted = true;
            const abort = new AbortController();
            this.guestPushProbe = {
              binding: savedPushProbe.binding, camera: device.device_sn, station: parent, channel, abort,
              continuous: savedPushProbe.continuous, archiveSavedMedia: savedPushProbe.archiveSavedMedia,
              savedDownloadAccount: savedPushProbe.savedDownloadAccount,
            };
            const claimDownload = savedPushProbe.claimSavedDownload;
            const archiveRoot = savedPushProbe.archiveSavedMedia ? process.env.BAIAMONTE_GUEST_ARCHIVE_DIR : undefined;
            const member = guestMembers[0];
            const canDownload = (claimDownload || archiveRoot) && !guestInventoryTruncated && selected && member &&
              !conflictingMembers && !conflictingRoutes && selectors.size === 1 && categories.size <= 1;
            if (claimDownload || savedPushProbe.archiveSavedMedia) {
              // Presence and equality only. Never log the identifiers themselves.
              const admin = member?.admin_user_id;
              rootMainLogger.info("Separate Guest S380 account forms", {
                accountLabel: savedPushProbe.savedDownloadAccount ?? "member",
                selectorPresent: selectors.size === 1,
                selectorDiffersFromMember: Boolean(member) && typeof admin === "string" && admin !== "" &&
                  admin !== member.member_user_id,
                shortUserIdPresent: typeof member?.short_user_id === "string" && member.short_user_id !== "",
              });
            }
            if ((claimDownload || savedPushProbe.archiveSavedMedia) && !canDownload) {
              rootMainLogger.info("Separate Guest S380 saved download", {
                outcome: "station_scope_unconfirmed",
                blockers: guestSavedDownloadBlockers({
                  downloadMode: Boolean(claimDownload || archiveRoot), inventoryTruncated: guestInventoryTruncated,
                  routeSelected: Boolean(selected), stationMembers: stationMembers.filter(row => Object.keys(row).length).length,
                  guestMembers: guestMembers.length, conflictingMembers, conflictingRoutes: Boolean(conflictingRoutes),
                  selectors: selectors.size, categories: categories.size,
                }),
              });
            }
            let requestedDownload = false;
            let newestAttemptedEvent = 0;
            let pendingRecording: { path: string; eventTime: number } | undefined;
            let archiveAccessRejected = false;
            const acceptRecording = ({ path, eventTime }: { path: string; eventTime: number }): void => {
              if (!canDownload) {
                rootMainLogger.info("Separate Guest S380 saved download", { outcome: "station_scope_unconfirmed" });
                return;
              }
              const skipped = archiveAccessRejected ? "access_previously_rejected" :
                abort.signal.aborted ? "cancelled" :
                eventTime <= newestAttemptedEvent ? "duplicate_or_older" : undefined;
              if (skipped) {
                rootMainLogger.info("Separate Guest S380 saved download", { outcome: skipped });
                return;
              }
              if (requestedDownload) {
                if (archiveRoot && (!pendingRecording || pendingRecording.eventTime < eventTime)) {
                  pendingRecording = { path, eventTime };
                }
                return;
              }
              requestedDownload = true;
              newestAttemptedEvent = eventTime;
              const run = async () => {
                await wait(Math.max(0, eventTime + 45_000 - Date.now()), undefined, { signal: abort.signal });
                if (abort.signal.aborted || !mega.isAuthenticatedMember(member.member_user_id)) {
                  rootMainLogger.info("Separate Guest S380 saved download", {
                    outcome: abort.signal.aborted ? "cancelled" : "station_membership_unverified",
                  });
                  return;
                }
                if (archiveRoot) {
                  if (Date.now() - eventTime > 120_000) {
                    rootMainLogger.info("Separate Guest S380 saved download", { outcome: "event_expired" });
                    return;
                  }
                  if (!await isNewGuestSavedEvent(archiveRoot, savedPushProbe.binding, device.device_sn, eventTime)) {
                    rootMainLogger.info("Separate Guest S380 saved download", { outcome: "already_archived_or_older" });
                    return;
                  }
                } else if (!claimDownload || !await claimDownload()) {
                  rootMainLogger.info("Separate Guest S380 saved download", { outcome: "attempt_unavailable" });
                  return;
                }
                let media: CompletedGuestMedia | undefined;
                const { key, catalog, saved } = await probeGuestS380Catalog(mega, {
                  stationSerial: parent, cameraSerial: device.device_sn, channel,
                  p2pDid: selected.p2pDid, cloudRoute: selected.route, category: [...categories][0],
                  memberType: 0, memberUserId: member.member_user_id, cipherSelector: [...selectors][0],
                  ...(savedPushProbe.savedDownloadAccount === "selector" ? { accountLabel: [...selectors][0] } : {}),
                }, undefined, {
                  path, signal: abort.signal, onMedia: archiveRoot ? completed => { media = completed; } : undefined,
                });
                rootMainLogger.info("Separate Guest S380 saved download", {
                  cloudResult: key, outcome: catalog, ...saved,
                });
                if (archiveRoot && (saved?.outcome === "command_rejected" ||
                    catalog === "station_membership_unverified")) archiveAccessRejected = true;
                if (!archiveRoot || !media || abort.signal.aborted || !mega.isAuthenticatedMember(member.member_user_id)) return;
                try {
                  const picture = await archiveGuestSavedMedia(
                    archiveRoot, savedPushProbe.binding, device.device_sn, parent, channel, eventTime, media, abort.signal,
                  );
                  if (picture && !abort.signal.aborted && mega.isAuthenticatedMember(member.member_user_id)) {
                    this.host.publishGuestSavedPicture?.(device.device_sn, picture);
                    rootMainLogger.info("Separate Guest archived media", { outcome: "stored" });
                  }
                } catch {
                  rootMainLogger.info("Separate Guest archived media", { outcome: "validation_or_write_failed" });
                }
              };
              void run().catch(() => rootMainLogger.info("Separate Guest S380 saved download", {
                outcome: abort.signal.aborted ? "cancelled" : "probe_failed",
              })).finally(() => {
                if (!archiveRoot) return;
                requestedDownload = false;
                const next = pendingRecording;
                pendingRecording = undefined;
                if (next) acceptRecording(next);
              });
            };
            const observe = () => observeGuestSavedPush(mega, { camera: device.device_sn, station: parent, channel },
              isSharedCloudCover, abort.signal, {
                minutes: savedPushProbe.minutes,
                continuous: savedPushProbe.continuous,
                onRegistered: () => rootMainLogger.info("Separate Guest saved push probe listening", {
                  registrationCompleted: true,
                }),
                ...(savedPushProbe.continuous ? {
                  onLiveness: (report: GuestPushLiveness) =>
                    rootMainLogger.info("Separate Guest saved push listener alive", report),
                } : {}),
                onNotification: report => rootMainLogger.info("Separate Guest saved push observation", report),
                onCover: cover => {
                  const probe = this.guestPushProbe;
                  if (probe?.abort === abort && cover.time > (probe.cover?.time ?? 0)) probe.cover = cover;
                },
                onRecording: acceptRecording,
              });
            const follow = async () => {
              let retryDelay = 15_000;
              do {
                const result = await observe().catch(() => undefined);
                rootMainLogger.info("Separate Guest saved push probe", {
                  registrationCompleted: result?.registrationCompleted ?? false,
                  listenerStayedConnected: result?.listenerStayedConnected ?? false,
                  notificationArrived: result?.notificationArrived ?? false,
                  ...(result?.receivedCount !== undefined ? { receivedCount: result.receivedCount } : {}),
                  status: result?.status ?? "unavailable",
                });
                if (!savedPushProbe.continuous || abort.signal.aborted || !mega.hasValidSession()) break;
                if (result?.registrationCompleted) retryDelay = 15_000;
                await wait(retryDelay, undefined, { signal: abort.signal });
                retryDelay = Math.min(retryDelay * 2, 300_000);
              } while (!abort.signal.aborted && mega.hasValidSession());
            };
            void follow().catch(() => {
              if (!abort.signal.aborted) rootMainLogger.info("Separate Guest saved push probe restart unavailable");
            }).finally(() => {
              if (savedPushProbe.continuous && this.guestPushProbe?.abort === abort) this.closeGuestPushProbe();
            });
          }
        }
      }
    }
    if (savedPushProbe && !pushScopeVerified) this.closeGuestPushProbe();
    return [...rows.values()];
  }

  /** App dashboard covers for devices already represented by the mature legacy inventory. */
  public async getNativeDashboardCovers(): Promise<Map<string, NativeMegaDashboardCover>> {
    if (!this.megaLoggedIn) return new Map();
    try {
      const inventory = await this.loadNativeInventory();
      return extractNativeMegaDashboardCovers(inventory.devices ?? []);
    } catch (err) {
      rootMainLogger.warn("v6 dashboard covers unavailable; cached and push snapshots remain active", {
        error: getError(ensureError(err)),
      });
      return new Map();
    }
  }

  /**
   * Read every distinct native product catalog reported by this account. This is deliberately
   * background, read-only, and bounded; startup and existing controls never wait for catalog scans.
   */
  public refreshProductDataPointCatalogs(): Promise<void> {
    if (!this.megaLoggedIn) return Promise.resolve();
    if (this.productCatalogRefresh) return this.productCatalogRefresh;
    this.productCatalogRefresh = (async () => {
      const summary: MegaProductCatalogSummary = {
        attempted: 0,
        requests: 0,
        available: 0,
        empty: 0,
        failed: 0,
        dataPoints: 0,
        synthesized: 0,
        observedDataPoints: 0,
        knownDataPoints: 0,
        classifiedDataPoints: 0,
        unknownDataPoints: 0,
        effectiveAvailable: 0,
        effectiveDataPoints: 0,
      };
      const discovery: Record<string, unknown> = {
        legacyFallbackRequired: true,
        compatibility: {
          inventory: true,
          properties: true,
          cloudCommands: true,
          invitations: true,
          reason: "Mega descriptors do not yet authorize complete entity mapping or writes",
        },
        descriptors: { available: false, devices: 0 },
        ota: { requested: 0, records: 0 },
        firmware: { enabled: Boolean(this.host.config.firmwareResearch), packageAvailable: false },
      };
      try {
        const inventory = await this.loadNativeInventory();
        discovery.inventory = summarizeMegaHouseInventory(inventory);
        const observedCatalogs = buildObservedMegaProductCatalogs(inventory);
        const observedPoints = Object.values(observedCatalogs).flatMap((catalog) => catalog.data_point_list);
        discovery.observedSchemas = {
          products: Object.keys(observedCatalogs).length,
          dataPoints: observedPoints.length,
          known: observedPoints.filter((point) => point.known).length,
          classified: observedPoints.filter((point) => point.confidence === "classified").length,
          unknown: observedPoints.filter((point) => point.confidence === "unresolved").length,
          models: Object.fromEntries(
            Object.entries(observedCatalogs).map(([model, catalog]) => [
              model,
              {
                dataPoints: catalog.data_point_list.length,
                known: catalog.data_point_list.filter((point) => point.known).length,
                classified: catalog.data_point_list.filter((point) => point.confidence === "classified").length,
                unknown: catalog.data_point_list.filter((point) => point.confidence === "unresolved").length,
                knownIds: catalog.data_point_list
                  .filter((point) => point.known)
                  .map((point) => point.dp_id)
                  .sort((a, b) => a - b),
                unknownIds: catalog.data_point_list
                  .filter((point) => point.confidence === "unresolved")
                  .map((point) => point.dp_id)
                  .sort((a, b) => a - b),
                unresolvedDetails: catalog.data_point_list
                  .filter((point) => point.confidence === "unresolved")
                  .map((point) => ({
                    id: point.dp_id,
                    profiles: point.value_profiles,
                    shapes: point.value_shapes,
                  }))
                  .sort((a, b) => a.id - b.id),
                classifiedIds: catalog.data_point_list
                  .filter((point) => point.confidence === "classified")
                  .map((point) => ({
                    id: point.dp_id,
                    name: point.name,
                    family: point.classification,
                    profiles: point.value_profiles,
                  }))
                  .sort((a, b) => a.id - b.id),
              },
            ])
          ),
        };
        let relationDevices: unknown[] = [];
        try {
          this.nativeDeviceRelations ??= await (await this.getMegaApi()).getDeviceRelationsDecrypted("", 7);
          relationDevices = findMegaArray(this.nativeDeviceRelations, "devices");
        } catch {
          // The house inventory is still enough to continue the product catalog scan.
        }
        const relationProductAliases = relationDevices.map((entry) => {
          const wrapper = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
          const detail =
            wrapper.device && typeof wrapper.device === "object"
              ? (wrapper.device as Record<string, unknown>)
              : wrapper;
          const model = safeString(detail.device_model ?? detail.device_new_pn);
          const aliases = [safeString(detail.device_new_pn), safeString(detail.device_model)].filter(
            (code) => code.length > 0 && code.length <= 64
          );
          return { model, aliases };
        });
        const productAliases = new Map<string, string[]>();
        for (const device of inventory.devices ?? []) {
          const model = safeString(device.device_model ?? device.device_new_pn);
          if (!model) continue;
          const aliases = [safeString(device.device_new_pn), safeString(device.device_model)].filter(
            (code) => code.length > 0 && code.length <= 64
          );
          productAliases.set(model, Array.from(new Set([...(productAliases.get(model) ?? []), ...aliases])));
        }
        // Relation records sometimes carry a PN that is absent from the house response. Keep each
        // PN attached to its own model so aliases cannot inflate the connected-product count.
        for (const { model, aliases } of relationProductAliases) {
          if (!model) continue;
          productAliases.set(model, Array.from(new Set([...(productAliases.get(model) ?? []), ...aliases])));
        }
        const productTargets = Array.from(productAliases.entries()).slice(0, 64);
        const mega = await this.getMegaApi();
        try {
          this.nativeDeviceDetails ??= await mega.getDeviceDetailsDecrypted("", 7);
          const devices = findMegaArray(this.nativeDeviceDetails, "devices");
          rootMainLogger.info("v6 per-device capability descriptors loaded (contents redacted)", {
            devices: devices.length,
            available: devices.length > 0,
          });
          discovery.descriptors = { devices: devices.length, available: devices.length > 0 };
        } catch (err) {
          discovery.descriptors = { devices: 0, available: false, unavailable: true };
          // Catalog discovery remains useful even where this newer endpoint is unavailable.
        }

        const romRequests = (inventory.devices ?? [])
          .map((device) => ({
            device_type: `${safeString(device.device_model ?? device.device_new_pn)}_ota`,
            device_sn: safeString(device.device_sn),
            category: "eufy_home",
          }))
          .filter((device) => device.device_type.length > 4 && device.device_sn.length > 0)
          .slice(0, 64);
        const e10Request = romRequests.find((request) => request.device_type === "T87A0_ota");
        let targetedE10Records: Record<string, unknown>[] = [];
        if (e10Request) {
          const result = await mega.getRomVersionDecrypted(e10Request);
          const { outcome, httpStatus, vendorCode } = result;
          let diagnostic: Record<string, unknown> = { outcome, httpStatus, vendorCode };
          if (outcome === "accepted") {
            const candidates = readOtaRecordList(result.data);
            const records = (candidates ?? []).map(recordOf);
            const replyFields = describeOtaReply(result.data);
            discovery.e10TargetedReplyFields = replyFields;
            discovery.e10TargetedEnvelopeFields = result.envelopeFields;
            rootMainLogger.info("E10 targeted OTA reply field names and types", {
              envelope: result.envelopeFields, decoded: replyFields,
            });
            targetedE10Records = records
              .filter((record) => Object.keys(record).length > 0)
              .filter((record) =>
                (record.device_type == null || /^T87A0(?:_ota)?$/i.test(safeString(record.device_type))) &&
                (record.device_sn == null || record.device_sn === e10Request.device_sn)
              )
              .map((record) => ({ ...record, device_type: e10Request.device_type }));
            const replyObject = recordOf(result.data);
            const fieldCount = Object.keys(replyObject).length;
            const emptyObject = result.data && typeof result.data === "object" &&
              !Array.isArray(result.data) && fieldCount === 0;
            const reasonOnly = fieldCount === 1 && typeof replyObject.reason === "string";
            diagnostic = {
              ...diagnostic,
              outcome: targetedE10Records.length > 0 ? "records" :
                result.data === undefined ? "data_missing" :
                reasonOnly ? "no_offer_reason_only" :
                emptyObject ? "empty_object" :
                result.data === null || candidates?.length === 0 ? "empty" :
                candidates === undefined ? "unexpected_reply_shape" :
                records.some((record) => Object.keys(record).length > 0) ? "scope_mismatch" : "unexpected_reply_shape",
              recordCount: targetedE10Records.length,
              packageOffered: targetedE10Records.some((item) => safeString(recordOf(item.full_package).file_path).length > 0),
            };
          }
          discovery.e10TargetedOta = diagnostic;
          rootMainLogger.info("E10 targeted OTA metadata result", diagnostic);
        } else {
          discovery.e10TargetedOta = { outcome: "not_in_inventory" };
        }
        if (romRequests.length > 0) {
          let batchRecords: Record<string, unknown>[] = [];
          let batchUnavailable = false;
          try {
            this.nativeRomVersions ??= await mega.getRomVersionsDecrypted(romRequests);
            batchRecords = romRecords(this.nativeRomVersions);
          } catch {
            batchUnavailable = true;
          }
          const records = [...targetedE10Records, ...batchRecords];
          discovery.ota = {
            requested: romRequests.length,
            records: records.length,
            packages: records.filter((record) => safeString(recordOf(record.full_package).file_path).length > 0).length,
            ...(batchUnavailable && { unavailable: true }),
          };
          discovery.e10Ota = summarizeE10OtaRecords(targetedE10Records, batchRecords);
          try {
            discovery.firmware = await this.saveE10Firmware(records);
          } catch {
            discovery.firmware = {
              enabled: true,
              packageAvailable: records.some((record) =>
                safeString(record.device_type).toUpperCase().startsWith("T87A0") &&
                safeString(recordOf(record.full_package).file_path).length > 0
              ),
              downloaded: false,
              verificationFailed: true,
            };
          }
          rootMainLogger.info("v6 OTA metadata loaded without starting upgrades (contents redacted)", {
            requested: romRequests.length,
            records: records.length,
          });
        }
        // This is a separate official catalog, not a fabricated numeric parameter mapping.
        try {
          const descriptions = await mega.getThingsListDecrypted(productTargets.map(([code]) => code));
          const rows = findMegaArray(descriptions, "things_list");
          discovery.thingDescriptions = {
            requested: productTargets.length, available: rows.length,
            properties: rows.reduce<number>((n, row) => n + (Array.isArray(recordOf(row).properties) ? (recordOf(row).properties as unknown[]).length : 0), 0),
            actions: rows.reduce<number>((n, row) => n + (Array.isArray(recordOf(row).actions) ? (recordOf(row).actions as unknown[]).length : 0), 0),
          };
        } catch { discovery.thingDescriptions = { requested: productTargets.length, available: 0, unavailable: true }; }
        for (const [productCode, aliases] of productTargets) {
          summary.attempted++;
          try {
            let catalog: unknown = { data_point_list: [] };
            let points: unknown[] = [];
            let successfulRequest = false;
            for (const alias of aliases) {
              summary.requests++;
              try {
                catalog = await mega.getProductDataPointsDecrypted(alias);
                successfulRequest = true;
                points = Array.isArray(catalog) ? catalog : findMegaArray(catalog, "data_point_list");
                if (points.length > 0) break;
              } catch {
                // A PN alias can be unknown to one rollout while the model code remains valid.
              }
            }
            if (!successfulRequest) throw new Error("No product catalog alias succeeded");
            this.productDataPointCatalogs.set(productCode, catalog);
            summary.dataPoints += points.length;
            if (points.length === 0) {
              summary.empty++;
              const observed = observedCatalogs[productCode];
              if (observed && observed.data_point_list.length > 0) {
                this.productDataPointCatalogs.set(productCode, observed);
                summary.synthesized++;
                summary.observedDataPoints += observed.data_point_list.length;
                summary.knownDataPoints += observed.data_point_list.filter((point) => point.known).length;
                summary.classifiedDataPoints += observed.data_point_list.filter(
                  (point) => point.confidence === "classified"
                ).length;
                summary.unknownDataPoints += observed.data_point_list.filter(
                  (point) => point.confidence === "unresolved"
                ).length;
              }
            } else summary.available++;
          } catch {
            summary.failed++;
          }
        }
        summary.effectiveAvailable = summary.available + summary.synthesized;
        summary.effectiveDataPoints = summary.dataPoints + summary.observedDataPoints;
        rootMainLogger.info("v6 product data-point catalog scan complete (product codes and values redacted)", summary);
        discovery.catalogs = summary;
        this.writeMegaStatus(discovery);
      } catch (err) {
        rootMainLogger.warn("v6 product data-point catalog scan unavailable", { error: getError(ensureError(err)) });
        discovery.catalogs = summary;
        discovery.unavailable = true;
        this.writeMegaStatus(discovery);
      }
    })();
    return this.productCatalogRefresh;
  }

  /**
   * Lazily create (and restore) the v6 mega client. The persisted session (token ~30 days) is
   * reused so normal startups need no extra login/2FA; it is dropped if the credentials changed.
   */
  public async getMegaApi(): Promise<MegaHTTPApi> {
    if (!this.megaApi) {
      this.megaApi = new MegaHTTPApi({
        ab: this.host.config.country ?? "US",
        osType: "android",
        phoneModel: this.host.config.trustedDeviceName,
        openudid: this.host.persistentData.openudid || undefined,
      });
      await this.megaApi.init();
      const saved = this.host.persistentData.megaApi;
      if (saved) {
        const currentHash = megaLoginHash(
          this.host.config.username,
          this.host.config.password,
          this.host.persistentData.openudid
        );
        if (saved.login_hash && saved.login_hash !== currentHash) {
          rootMainLogger.debug("v6: credentials changed since last login, ignoring stored mega session");
        } else {
          this.megaApi.restoreSession(saved);
        }
      }
    }
    return this.megaApi;
  }

  /**
   * Register the FCM token on the v6 backend, best-effort. No-ops with a log when there is no valid
   * v6 session yet (not-yet-migrated account); a v6 failure is swallowed so legacy push is unaffected.
   */
  public async registerMegaPushToken(token: string): Promise<boolean> {
    try {
      const mega = await this.getMegaApi();
      if (!mega.hasValidSession()) {
        rootMainLogger.debug("v6 push: no valid mega session yet, skipping register (legacy still active)");
        return false;
      }
      const result = await mega.registerPushToken(token);
      if (result.code === 0) {
        // registerPushToken may have repaired a stale persisted ECDH identity. Save the refreshed
        // identity so the next add-on restart does not repeat the rejected-key handshake.
        this.host.persistentData.megaApi = mega.exportSession(
          megaLoginHash(this.host.config.username, this.host.config.password, this.host.persistentData.openudid)
        );
        this.host.writePersistentData();
        rootMainLogger.info("v6 push: FCM token registered on the eufy_mega backend");
        return true;
      }
      rootMainLogger.warn("v6 push: register_push_token returned a non-zero code", {
        code: result.code,
        msg: result.msg,
      });
      return false;
    } catch (err) {
      rootMainLogger.warn("v6 push: register failed (legacy push unaffected)", { error: getError(ensureError(err)) });
      return false;
    }
  }

  /**
   * Authenticate against the v6 backend.
   *  1. first call -> on `26052` triggers the email code and returns "tfa_required"; on a captcha
   *     challenge it emits "captcha request" and returns "captcha_required".
   *  2. with a code/captcha -> completes login; the session is persisted (token ~30 days) so later
   *     startups reuse it with no relogin/2FA.
   *
   * Backend-enforced lockout (too many incorrect / max login limit) is surfaced as "locked" so the
   * caller stops retrying instead of deepening the lockout.
   */
  public async loginMega(
    verifyCode?: string,
    captcha?: { captchaId: string; answer: string }
  ): Promise<MegaLoginResult> {
    try {
      const mega = await this.getMegaApi();
      if (mega.hasValidSession() && !verifyCode && !captcha) return "ok";

      await mega.estimateDomain();
      await mega.keyExchange(mega.clusterHost("openapi"));
      const result = await mega.login(this.host.config.username!, this.host.config.password!, verifyCode, captcha);

      if (result.code === ResponseErrorCode.CODE_NEED_VERIFY_CODE) {
        await mega.sendVerifyCode();
        this.pendingChallenge = "mega";
        this.host.emitTfaRequest();
        rootMainLogger.info("v6 login: email 2FA required — call loginMega(code) with the received code");
        return "tfa_required";
      }
      if (
        result.code === ResponseErrorCode.LOGIN_NEED_CAPTCHA ||
        result.code === ResponseErrorCode.LOGIN_CAPTCHA_ERROR
      ) {
        const c = await mega.generateCaptcha();
        this.pendingChallenge = "mega";
        this.host.emitCaptchaRequest(c.captcha_id, c.item);
        rootMainLogger.info("v6 login: captcha required — call loginMega(undefined, {captchaId, answer})");
        return "captcha_required";
      }
      if (
        result.code === ResponseErrorCode.CODE_PASSWORD_TOO_MANY_INCORRECT ||
        result.code === ResponseErrorCode.CODE_PASSWORD_WRONG_FIVE_TIMES ||
        result.code === ResponseErrorCode.CODE_MAX_LOGIN_LIMIT
      ) {
        rootMainLogger.warn("v6 login temporarily locked by the backend — stop retrying", {
          code: result.code,
          msg: result.msg,
        });
        return "locked";
      }
      if (result.code !== 0) {
        rootMainLogger.warn("v6 login failed", { code: result.code, msg: result.msg });
        return "failed";
      }
      this.host.persistentData.megaApi = mega.exportSession(
        megaLoginHash(this.host.config.username, this.host.config.password, this.host.persistentData.openudid)
      );
      this.host.writePersistentData();
      rootMainLogger.info("v6 login: success, mega session persisted");
      return "ok";
    } catch (err) {
      rootMainLogger.error("v6 login error", { error: getError(ensureError(err)) });
      return "failed";
    }
  }

  /** Serialised connect(): concurrent callers await the in-flight run instead of racing it. */
  public connect(options?: LoginOptions): Promise<void> {
    if (this.connectInProgress) return this.connectInProgress;
    this.connectInProgress = this.runConnect(options).finally(() => {
      this.connectInProgress = undefined;
    });
    return this.connectInProgress;
  }

  private async runConnect(options?: LoginOptions): Promise<void> {
    const megaCaptcha = options?.captcha
      ? { captchaId: options.captcha.captchaId, answer: options.captcha.captchaCode }
      : undefined;

    // PHASE 1 — v6 first. Run it unless a challenge is currently outstanding for the LEGACY side.
    if (this.pendingChallenge !== "legacy") {
      const megaResult = await this.loginMega(options?.verifyCode, megaCaptcha);
      if (megaResult === "tfa_required" || megaResult === "captcha_required") {
        // loginMega already recorded pendingChallenge="mega" and prompted the consumer.
        return;
      }
      this.megaLoggedIn = megaResult === "ok";
      this.pendingChallenge = undefined;
      if (this.megaLoggedIn) await this.runInventoryDiagnostic();
    }

    // PHASE 2 — legacy afterwards, best-effort. A code/captcha just used by mega is not valid here;
    // the legacy login emits its OWN tfa/captcha event (which records pendingChallenge="legacy" via
    // the host) and we wait for the next connect(). If legacy has been decommissioned, its login
    // simply fails and we carry on with v6 only.
    if (!this.host.api.isConnected()) {
      const legacyOptions =
        this.pendingChallenge === "legacy"
          ? options
          : ({ ...options, verifyCode: undefined, captcha: undefined } as LoginOptions);
      this.pendingChallenge = undefined;
      await this.host.legacyConnect(legacyOptions);
      // legacyConnect may have recorded pendingChallenge="legacy" via the host's api-event hooks.
      if (this.pendingChallenge === "legacy" && !this.host.api.isConnected()) return;
    }

    // PHASE 3 — both backends settled. Signal the app ONCE, only if a login actually succeeded.
    if (this.megaLoggedIn || this.host.api.isConnected()) {
      await this.host.onAPIConnect();
      void this.refreshProductDataPointCatalogs();
    } else {
      rootMainLogger.warn("connect: neither v6 nor legacy login succeeded — not signalling connected");
      this.host.onConnectionError(new Error("Login failed on both backends"));
    }
  }
}
