const mockLogger = { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() };
jest.mock("../../logging", () => ({ rootMainLogger: mockLogger, rootHTTPLogger: mockLogger }));

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as guestCatalog from "../guestS380Catalog";
import * as guestPush from "../guestSavedPushProbe";
import { findMegaArray, latestSharedLocalEvent, MegaTransition, MegaTransitionHost, translateNativeMegaDevice, translateSharedGuestCamera } from "../megaTransition";
import { describeOtaReply, readOtaRecordList, summarizeE10OtaRecords } from "../otaDiagnostics";
import { DeviceType, PropertyName } from "../types";
import { Camera } from "../device";
import { HTTPApi } from "../api";
import { MegaHTTPApi } from "../megaApi";

const host = {
  config: {},
  persistentData: {},
  api: { isConnected: () => true, getPortalInventory: async () => [] },
  writePersistentData: jest.fn(),
  emitTfaRequest: jest.fn(),
  emitCaptchaRequest: jest.fn(),
  legacyConnect: jest.fn(),
  onAPIConnect: jest.fn(),
  onConnectionError: jest.fn(),
} as unknown as MegaTransitionHost;

describe("native Mega inventory augmentation", () => {
  afterEach(() => jest.clearAllMocks());

  it("finds modeled arrays through retained Mega response wrappers", () => {
    expect(findMegaArray({ data: { data: { data_point_list: [{ code: "a" }] } } }, "data_point_list")).toEqual([
      { code: "a" },
    ]);
    expect(findMegaArray({ data: { unrelated: [] } }, "devices")).toEqual([]);
  });

  it("translates the E10 to a non-camera read-only device without sensitive native fields", () => {
    const translated = translateNativeMegaDevice({
      device_sn: "display-serial",
      device_name: "Hall Display",
      device_model: "T87A0",
      category: "eufy_mega",
      device_type: 1,
      mqtt_info: { host: "broker", port: 8883 },
      p2p_conn: "secret",
      app_conn: "secret",
      member: { email: "private@example.com" },
      params: [{ param_type: 8001, param_value: "private" }],
    });

    expect(translated).toBeDefined();
    expect(translated!.device_type).toBe(DeviceType.SMART_DISPLAY_E10);
    expect(translated!.device_type).not.toBe(DeviceType.CAMERA);
    expect(translated!.params).toEqual([]);
    expect(translated!.station_sn).toBe("");
    expect(translated!.baiamonte_native_source).toBe("mega");
    expect(translated!.baiamonte_connected).toBe("true");
    expect(JSON.stringify(translated)).not.toContain("broker");
    expect(JSON.stringify(translated)).not.toContain("private@example.com");
    expect(JSON.stringify(translated)).not.toContain("secret");
  });

  it("does not expose an unverified native product", () => {
    expect(translateNativeMegaDevice({ device_sn: "x", device_model: "T9999", category: "eufy_mega" })).toBeUndefined();
    expect(translateNativeMegaDevice({ device_sn: "x", device_model: "T87A0", category: "security" })).toBeUndefined();
  });

  it("fetches a catalog once for every distinct account product code and tolerates failures", async () => {
    const transition = new MegaTransition(host);
    const getProductDataPointsDecrypted = jest
      .fn()
      .mockResolvedValueOnce({ data_point_list: [{ code: "a" }, { code: "b" }] })
      .mockResolvedValueOnce({ data_point_list: [] })
      .mockRejectedValueOnce(new Error("not supported"));
    const getDeviceDetailsDecrypted = jest.fn().mockResolvedValue({ devices: [{ actions: [] }] });
    const getRomVersionsDecrypted = jest.fn().mockResolvedValue({ rom_versions: [] });
    const getRomVersionDecrypted = jest.fn().mockResolvedValue({
      outcome: "accepted", httpStatus: 200, vendorCode: 0, data: { rom_versions: [] },
    });
    (transition as any).megaLoggedIn = true;
    (transition as any).writeMegaStatus = jest.fn();
    (transition as any).nativeInventory = {
      devices: [
        { device_model: "T87A0", device_type: 119, device_sn: "display", category: "eufy_mega" },
        { device_model: "T87A0" },
        { device_new_pn: "T8600", params: [{ param_type: 60001, param_value: "private" }] },
        { device_model: "T9999" },
      ],
    };
    (transition as any).getMegaApi = jest.fn(async () => ({
      getProductDataPointsDecrypted,
      getDeviceDetailsDecrypted,
      getRomVersionsDecrypted,
      getRomVersionDecrypted,
    }));

    await transition.refreshProductDataPointCatalogs();

    expect(getProductDataPointsDecrypted).toHaveBeenCalledTimes(3);
    expect(getProductDataPointsDecrypted.mock.calls.map(([code]) => code).sort()).toEqual(["T8600", "T87A0", "T9999"]);
    expect(getDeviceDetailsDecrypted).toHaveBeenCalledWith("", 7);
    expect(getRomVersionsDecrypted).toHaveBeenCalledWith([
      { device_type: "T87A0_ota", device_sn: "display", category: "eufy_home" },
    ]);
    expect(getRomVersionDecrypted).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith("E10 targeted OTA metadata result", {
      outcome: "empty", httpStatus: 200, vendorCode: 0, recordCount: 0, packageOffered: false,
    });
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining("catalog scan complete"), {
      attempted: 3,
      requests: 3,
      available: 1,
      empty: 1,
      failed: 1,
      dataPoints: 2,
      synthesized: 1,
      observedDataPoints: 1,
      knownDataPoints: 1,
      classifiedDataPoints: 0,
      unknownDataPoints: 0,
      effectiveAvailable: 2,
      effectiveDataPoints: 3,
    });
    expect((transition as any).writeMegaStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        observedSchemas: expect.objectContaining({
          models: expect.objectContaining({
            T8600: expect.objectContaining({ knownIds: [60001], unknownIds: [] }),
          }),
        }),
      })
    );
  });

  it("tries a distinct new-PN catalog alias before falling back to the model", async () => {
    const transition = new MegaTransition(host);
    const getProductDataPointsDecrypted = jest
      .fn()
      .mockResolvedValueOnce({ data_point_list: [] })
      .mockResolvedValueOnce({ data_point_list: [{ code: "motion", dp_id: 1 }] });
    (transition as any).megaLoggedIn = true;
    (transition as any).loadNativeInventory = jest.fn(async () => ({
      devices: [{ device_model: "T9999", device_new_pn: "T9999_NEW", params: [] }],
    }));
    (transition as any).getMegaApi = jest.fn(async () => ({
      getProductDataPointsDecrypted,
      getDeviceRelationsDecrypted: jest.fn(async () => ({ devices: [] })),
      getDeviceDetailsDecrypted: jest.fn(async () => ({ devices: [] })),
      getRomVersionsDecrypted: jest.fn(async () => []),
    }));
    (transition as any).writeMegaStatus = jest.fn();

    await transition.refreshProductDataPointCatalogs();

    expect(getProductDataPointsDecrypted.mock.calls.map(([code]: [string]) => code)).toEqual(["T9999_NEW", "T9999"]);
  });
});

describe("E10 OTA diagnostics", () => {
  it("describes names and types without recording values or dynamic identifier keys", () => {
    const reply = {
      result: { rom_versions: [{ file_path: "https://host.invalid/?token=private", file_size: 128 }, { file_size: null }] },
      "user@example.com": "address",
      "ffeeddccbbaa00112233445566778899": "credential",
    };
    expect(describeOtaReply(reply)).toEqual({
      "$": ["object"],
      "$.result": ["object"],
      "$.result.rom_versions": ["array"],
      "$.result.rom_versions[]": ["object"],
      "$.result.rom_versions[].file_path": ["string"],
      "$.result.rom_versions[].file_size": ["null", "number"],
    });
    expect(readOtaRecordList({ result: { payload: { devices: [] } } })).toEqual([]);
    expect(readOtaRecordList({ unknown: { rom_versions: [] } })).toBeUndefined();
  });

  it("passes a package from the exact targeted response to the saver even if the batch call fails", async () => {
    const transition = new MegaTransition(host);
    const fullPackage = { file_path: "https://www.eufy.com/private.zip?secret=value", file_size: 8 };
    (transition as any).megaLoggedIn = true;
    (transition as any).nativeInventory = { devices: [{ device_model: "T87A0", device_sn: "display" }] };
    (transition as any).writeMegaStatus = jest.fn();
    (transition as any).saveE10Firmware = jest.fn().mockResolvedValue({
      enabled: true, packageAvailable: true, downloaded: true,
    });
    (transition as any).getMegaApi = jest.fn(async () => ({
      getRomVersionDecrypted: jest.fn().mockResolvedValue({
        outcome: "accepted", httpStatus: 200, vendorCode: 0,
        data: { data: { payload: { rom_versions: [
          { rom_version_name: "V2.3.00", full_package: fullPackage },
          { device_sn: "other-display", rom_version_name: "V9.0", full_package: fullPackage },
        ] } } },
      }),
      getRomVersionsDecrypted: jest.fn().mockRejectedValue(new Error("private response")),
      getProductDataPointsDecrypted: jest.fn().mockResolvedValue([]),
    }));
    await transition.refreshProductDataPointCatalogs();
    expect((transition as any).saveE10Firmware).toHaveBeenCalledWith([
      { device_type: "T87A0_ota", rom_version_name: "V2.3.00", full_package: fullPackage },
    ]);
    expect((transition as any).writeMegaStatus).toHaveBeenCalledWith(expect.objectContaining({
      e10TargetedOta: { outcome: "records", httpStatus: 200, vendorCode: 0, recordCount: 1, packageOffered: true },
      ota: expect.objectContaining({ unavailable: true }),
    }));
    expect((transition as any).writeMegaStatus).toHaveBeenCalledWith(expect.objectContaining({
      e10TargetedReplyFields: expect.objectContaining({
        "$.data.payload.rom_versions[].full_package.file_path": ["string"],
      }),
    }));
    expect(JSON.stringify((transition as any).writeMegaStatus.mock.calls)).not.toContain("secret=value");
  });

  it("recognizes a successful reason-only OTA reply without recording the reason or writing a package", async () => {
    const transition = new MegaTransition(host);
    (transition as any).megaLoggedIn = true;
    (transition as any).nativeInventory = { devices: [{ device_model: "T87A0", device_sn: "display" }] };
    (transition as any).writeMegaStatus = jest.fn();
    (transition as any).saveE10Firmware = jest.fn().mockResolvedValue({ enabled: true, packageAvailable: false });
    (transition as any).getMegaApi = jest.fn(async () => ({
      getRomVersionDecrypted: jest.fn().mockResolvedValue({
        outcome: "accepted", httpStatus: 200, vendorCode: 0, data: { reason: "private vendor text" },
        envelopeFields: { "$": ["object"], "$.data": ["string"] },
      }),
      getRomVersionsDecrypted: jest.fn().mockResolvedValue([]),
      getProductDataPointsDecrypted: jest.fn().mockResolvedValue([]),
    }));
    await transition.refreshProductDataPointCatalogs();
    expect((transition as any).saveE10Firmware).toHaveBeenCalledWith([]);
    expect((transition as any).writeMegaStatus).toHaveBeenCalledWith(expect.objectContaining({
      e10TargetedOta: { outcome: "no_offer_reason_only", httpStatus: 200, vendorCode: 0, recordCount: 0, packageOffered: false },
      e10TargetedReplyFields: { "$": ["object"], "$.reason": ["string"] },
    }));
    expect(JSON.stringify((transition as any).writeMegaStatus.mock.calls)).not.toContain("private vendor text");
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain("private vendor text");
  });

  it("saves the download only after the vendor size and MD5 match", async () => {
    const root = mkdtempSync(join(tmpdir(), "e10-ota-"));
    const bytes = "synthetic-firmware";
    const digest = (algorithm: string) => createHash(algorithm).update(bytes).digest("hex");
    const url = "https://updates.eufy.com/test-file.zip";
    const response = () => {
      const body = new Response(bytes);
      Object.defineProperty(body, "url", { value: url });
      return body;
    };
    const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    try {
      const transition = new MegaTransition({
        ...host, config: { ...host.config, firmwareResearch: true, firmwareResearchDir: root },
      });
      const packageFor = (version: string, md5: string) => [{
        device_type: "T87A0_ota", rom_version_name: version,
        full_package: { file_path: url, file_size: bytes.length, file_md5: md5 },
      }];
      await expect((transition as any).saveE10Firmware(packageFor("invalid", "0".repeat(32))))
        .rejects.toThrow("MD5 verification failed");
      expect(existsSync(join(root, "T87A0", "T87A0-invalid.zip"))).toBe(false);
      expect(existsSync(join(root, "T87A0", "T87A0-invalid.zip.part"))).toBe(false);
      await expect((transition as any).saveE10Firmware(packageFor("test", digest("md5")))).resolves.toMatchObject({
        downloaded: true, sha256: digest("sha256"), vendorSizeVerified: true, vendorMd5Verified: true,
      });
      expect(readFileSync(join(root, "T87A0", "T87A0-test.zip"), "utf8")).toBe(bytes);
    } finally {
      fetch.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the targeted response and retains only safe package metadata", () => {
    const result = summarizeE10OtaRecords(
      [
        {
          rom_version_name: "V2.12.04",
          device_sn: "T87A0-SECRET",
          access_token: "secret",
          full_package: {
            file_name: "T87A0-update.zip",
            file_size: 123456,
            file_md5: "0123456789abcdef0123456789ABCDEF",
            file_path: "https://updates.eufy.com/private/file.zip?token=secret",
          },
          delta_package: {
            file_name: "delta.bin",
            file_size: 42,
            file_path: "https://cdn.example.invalid/delta.bin?signature=secret",
          },
        },
      ],
      [{ device_type: "T87A0_ota", rom_version_name: "WRONG" }]
    );

    expect(result).toEqual({
      recordFound: true,
      returnedFieldNames: ["access_token", "delta_package", "device_sn", "full_package", "rom_version_name"],
      packageObjects: [
        {
          name: "delta_package",
          returnedFieldNames: ["file_name", "file_path", "file_size"],
          filename: "delta.bin",
          size: 42,
          md5: null,
          filePathPresent: true,
          urlHostname: "cdn.example.invalid",
        },
        {
          name: "full_package",
          returnedFieldNames: ["file_md5", "file_name", "file_path", "file_size"],
          filename: "T87A0-update.zip",
          size: 123456,
          md5: "0123456789abcdef0123456789abcdef",
          filePathPresent: true,
          urlHostname: "updates.eufy.com",
        },
      ],
      rom_version_name: "V2.12.04",
    });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(JSON.stringify(result)).not.toContain("token=");
    expect(JSON.stringify(result)).not.toContain("signature=");
  });

  it("matches a batch E10 record and rejects unsafe values", () => {
    expect(
      summarizeE10OtaRecords(
        [],
        [
          { device_type: "T8400_ota", rom_version_name: "wrong" },
          {
            device_type: "T87A0_ota",
            rom_version_name: "V2.12.04?token=secret",
            full_package: {
              file_name: "../unsafe.zip",
              file_size: -1,
              file_md5: "not-an-md5",
              file_path: "http://updates.eufy.com/file.zip?token=secret",
            },
          },
        ]
      )
    ).toMatchObject({
      recordFound: true,
      rom_version_name: null,
      packageObjects: [
        {
          filename: null,
          size: null,
          md5: null,
          filePathPresent: true,
          urlHostname: null,
        },
      ],
    });
  });

  it("reports no record without leaking batch data", () => {
    expect(summarizeE10OtaRecords([], [{ device_type: "T8400_ota", full_package: { file_path: "secret" } }])).toEqual({
      recordFound: false,
      returnedFieldNames: [],
      packageObjects: [],
    });
  });
});


const sharedGuest = {
  device_sn: "T8170SHAREDTEST00", device_name: "Guest camera", device_model: "T8170",
  device_type: DeviceType.CAMERA, member: { member_type: 0, admin_user_id: "do-not-copy" },
  station_sn: "T9000TEST", p2p_did: "do-not-copy", permission: { canChangeState: true },
  cover_path: "https://images.eufy.com/saved.jpg", cover_time: 1796890500,
};

it("projects the scoped guest camera without station credentials or advertised rights", () => {
  expect(translateSharedGuestCamera(sharedGuest, "shared-home")).toMatchObject({
    device_sn: sharedGuest.device_sn, house_id: "shared-home", station_sn: "",
    baiamonte_read_only: true, permission: {}, member: {}, params: [],
    cover_path: sharedGuest.cover_path,
  });
  expect(JSON.stringify(translateSharedGuestCamera(sharedGuest, "shared-home"))).not.toContain("do-not-copy");
  expect(translateSharedGuestCamera({ ...sharedGuest, member: { member_type: 1 } }, "")).toBeUndefined();
  expect(translateSharedGuestCamera({ ...sharedGuest, cover_path: "https://localhost/secret" }, "")?.cover_path).toBe("");
});

it("discovers an authenticated shared-only camera, deduplicates the default row and tolerates a denied Home", async () => {
  const transition = new MegaTransition(host);
  const read = jest.fn(async (home?: string) => {
    if (home === "denied-home") throw new Error("forbidden");
    if (home === "guest-home") return { data: { devices: [sharedGuest, { ...sharedGuest, device_sn: "T8170ONLYSHARED00" }] } };
    return { devices: [sharedGuest] };
  });
  Object.assign(transition, {
    megaLoggedIn: true,
    getMegaApi: async () => ({
      getSharedHomeScopesDecrypted: async () => ({
        house_infos: [{ house_id: "denied-home" }, { house_id: "guest-home" }, { house_id: "guest-home" }],
      }),
      getSharedHomeInventoryDecrypted: read,
      getDeviceRelationsDecrypted: async () => ({ devices: [] }),
    }),
  });
  const devices = await transition.getSharedGuestCameras();
  expect(read.mock.calls).toEqual([[undefined], ["denied-home"], ["guest-home"]]);
  expect(devices).toHaveLength(2);
  expect(devices.every((device) => device.house_id === "guest-home")).toBe(true);
});

it("discovers only explicitly guest-marked relation devices and counts each source without identifiers", async () => {
  const transition = new MegaTransition(host);
  const relationDevice = { ...sharedGuest, device_sn: "T8170RELATION000", member: undefined };
  const getDeviceRelationsDecrypted = jest.fn(async () => ({ data: { devices: [
    { device: relationDevice, member: { member_type: 0 }, house_id: "guest-home" },
    { device: { ...relationDevice, device_sn: "T8170RELATION001" } },
    { device: { ...relationDevice, device_sn: "T8170RELATION002", member: { member_type: 1 } }, member: { member_type: 0 } },
    { device: { ...relationDevice, device_sn: "T8170RELATION003", member: { member_type: 2 } } },
    { device: { ...relationDevice, device_sn: "T8170RELATION004", device_type: -1 }, member: { member_type: 0 } },
    { device: { ...relationDevice, device_sn: "T8170RELATION005", house_id: "elsewhere" },
      member: { member_type: 0 }, house_id: "guest-home" },
    { device: sharedGuest, member: { member_type: 0 } },
  ] } }));
  Object.assign(transition, {
    megaLoggedIn: true,
    getMegaApi: async () => ({
      getSharedHomeScopesDecrypted: async () => ({ house_infos: [{ house_id: "guest-home" }] }),
      getSharedHomeInventoryDecrypted: async (id?: string) => id ? { devices: [sharedGuest] } : { unknown: [] },
      getDeviceRelationsDecrypted,
    }),
  });
  const rows = await transition.getSharedGuestCameras();
  expect(getDeviceRelationsDecrypted).toHaveBeenCalledTimes(1);
  expect(getDeviceRelationsDecrypted).toHaveBeenCalledWith("", 7);
  expect(rows.map(row => row.device_sn)).toEqual([sharedGuest.device_sn, relationDevice.device_sn]);
  expect(rows[1]).toMatchObject({ house_id: "guest-home", station_sn: "", params: [], permission: {}, baiamonte_read_only: true });
  expect(JSON.stringify(rows)).not.toContain("do-not-copy");
  expect(mockLogger.info).toHaveBeenLastCalledWith("Shared Eufy Home discovery", expect.objectContaining({
    guests: 2, unavailable: 0, sources: {
      webInventory: expect.objectContaining({ rows: 0, accepted: 0 }),
      homeDefault: expect.objectContaining({ unexpectedEnvelope: 1, rows: 0 }),
      homeScoped: expect.objectContaining({ rows: 1, accepted: 1 }),
      sharedRelations: expect.objectContaining({ rows: 7, nested: 7, accepted: 2, missingRole: 1, conflictingRole: 1,
        otherRole: 1, invalidCamera: 1, scopeMismatch: 1 }),
    },
  }));
  expect(JSON.stringify(mockLogger.info.mock.calls.at(-1))).not.toMatch(/T8170|guest-home|do-not-copy/);
});

it("uses only a connected bridge session for the optional official web inventory request", async () => {
  const api = Object.create(HTTPApi.prototype) as HTTPApi;
  const request = jest.fn(async () => ({ statusCode: 200, body: { code: 0, data: [sharedGuest] } }));
  Object.assign(api, {
    connected: true,
    token: "fixture-token",
    headers: {},
    requestPortalInventory: request,
  });
  expect(await api.getPortalInventory()).toEqual([sharedGuest]);
  expect(request).toHaveBeenCalledWith("v3/web/get_devs_list", {
    method: "POST",
    responseType: "json",
    headers: { "X-Auth-Token": "fixture-token" },
    json: { page: 0, num: 100, orderby: "", station_sn: "", device_sn: "" },
  });
  request.mockResolvedValueOnce({ statusCode: 401, body: { code: 401, data: [] } });
  await expect(api.getPortalInventory()).rejects.toThrow("request unavailable");
  expect(api.isConnected()).toBe(true);
  Object.assign(api, { connected: false });
  await expect(api.getPortalInventory()).rejects.toThrow("session unavailable");
  expect(request).toHaveBeenCalledTimes(2);
});

it("discovers a portal-only guest camera without retaining bridge control fields", async () => {
  const portalOnly = { ...sharedGuest, device_sn: "T8160PORTAL0000", device_model: "T8160", device_type: 19 };
  const transition = new MegaTransition({ ...host, api: {
    ...host.api,
    getPortalInventory: async () => [portalOnly, { ...portalOnly, device_sn: "T8160PORTAL0001",
      member: { member_type: 2 } }],
  } as unknown as HTTPApi });
  Object.assign(transition, {
    megaLoggedIn: true,
    getMegaApi: async () => ({
      getSharedHomeScopesDecrypted: async () => ({ house_infos: [] }),
      getSharedHomeInventoryDecrypted: async () => ({ devices: [] }),
      getDeviceRelationsDecrypted: async () => ({ devices: [] }),
    }),
  });
  const rows = await transition.getSharedGuestCameras();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ device_sn: portalOnly.device_sn, station_sn: "",
    device_type: 19, params: [], permission: {}, baiamonte_read_only: true });
});

it("limits a separate authenticated Guest profile to one explicit matching camera", async () => {
  const transition = new MegaTransition(host);
  const target = { ...sharedGuest, device_sn: "T8170GUESTALT01", device_name: "Target Fixture" };
  const other = { ...sharedGuest, device_sn: "T8170GUESTALT02", device_name: "Other Fixture" };
  const owner = { ...target, device_sn: "T8170GUESTALT03", station_sn: "T8030UNRELATED01", member: { member_type: 2 } };
  const read = jest.fn(async (): Promise<unknown> => ({ devices: [target, other, owner] }));
  (transition as any).guestProfile = {
    getClient: async () => ({
      camera: "target fixture",
      client: {
        getSharedHomeInventoryDecrypted: read,
        getSharedHomeScopesDecrypted: async () => ({ house_infos: [] }),
        getDeviceRelationsDecrypted: async () => ({ devices: [] }),
      },
    }),
  };
  const rows = await transition.getSharedGuestCameras();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ device_sn: target.device_sn, station_sn: "",
    params: [], permission: {}, baiamonte_separate_guest_profile: true });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "reported" });
  expect(JSON.stringify(mockLogger.info.mock.calls)).not.toMatch(/T9000TEST|T8030UNRELATED01/);
  mockLogger.info.mockClear();
  read.mockResolvedValueOnce({ devices: [{ ...target, station_sn: "", parent_sn: "T8030FIXTURE01" }] });
  const parentOnly = await transition.getSharedGuestCameras();
  expect(parentOnly[0]).toMatchObject({ station_sn: "", permission: {}, baiamonte_read_only: true });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "reported" });
  expect(JSON.stringify([parentOnly, mockLogger.info.mock.calls])).not.toContain("T8030FIXTURE01");
  for (const [station, status] of [["", "missing"], [target.device_sn, "self"]]) {
    read.mockResolvedValueOnce({ devices: [{ ...target, station_sn: station }] });
    expect(await transition.getSharedGuestCameras()).toHaveLength(1);
    expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status });
  }
  read.mockResolvedValueOnce({ devices: [target, { ...target, station_sn: "T8030CONFLICT01" }] });
  expect(await transition.getSharedGuestCameras()).toHaveLength(1);
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "conflicting" });
  mockLogger.info.mockClear();
  read.mockResolvedValueOnce({ devices: [{ ...target, parent_sn: "T8030CONFLICT01" }] });
  expect(await transition.getSharedGuestCameras()).toHaveLength(1);
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "conflicting" });
  mockLogger.info.mockClear();
  const targetWithoutParent = { ...target, station_sn: "", house_id: "guest-home" };
  const relation = { device_sn: target.device_sn, parent_sn: "T8030ECOLOGY01", house_id: "guest-home" };
  const unrelatedRelations = [
    { ...relation, device_sn: other.device_sn },
    { ...relation, house_id: "other-home" },
    { ...relation, member: { member_type: 2 } },
  ];
  read.mockResolvedValueOnce({ data: { devices: [targetWithoutParent], ecology_devices: unrelatedRelations } });
  expect(await transition.getSharedGuestCameras()).toHaveLength(1);
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "missing" });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive inventory join", { responses: 1, matchedRows: 0 });
  mockLogger.info.mockClear();
  read.mockResolvedValueOnce({ data: { devices: [targetWithoutParent], ecology_devices: [...unrelatedRelations, relation] } });
  const joined = await transition.getSharedGuestCameras();
  expect(joined[0]).toMatchObject({ station_sn: "", permission: {}, baiamonte_read_only: true });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive inventory join", { responses: 1, matchedRows: 1 });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest archive parent metadata", { status: "reported" });
  expect(JSON.stringify([joined, mockLogger.info.mock.calls])).not.toContain(relation.parent_sn);
  read.mockResolvedValueOnce({ devices: [target, { ...target, device_sn: "T8170GUESTALT04" }] });
  expect(await transition.getSharedGuestCameras()).toEqual([]);
});

it("finds the exact S380 in existing Guest inventory without looking up descriptors", async () => {
  const transition = new MegaTransition(host);
  const extraRequest = jest.fn();
  const home = "fixture-home";
  const parent = "T8030FIXTURE001";
  const camera = { ...sharedGuest, house_id: home, station_sn: parent, device_channel: 4 };
  const station = { device_sn: parent, device_type: 18, device_name: "Private station name",
    p2p_did: "private-routing-id", app_conn: "private-routing-data" };
  const inventory = jest.fn(async (): Promise<unknown> => ({ devices: [camera] }));
  const relations = jest.fn(async (): Promise<unknown> => ({ devices: [{ device: station }] }));
  Object.assign(transition, {
    guestProfile: {
      getClient: async () => ({
        camera: camera.device_name.toLowerCase(),
        client: {
          getSharedHomeScopesDecrypted: async () => ({ house_infos: [{ house_id: home }] }),
          getSharedHomeInventoryDecrypted: inventory,
          getDeviceRelationsDecrypted: relations,
          getDeviceDetailsDecrypted: extraRequest,
          getGuestLocalEventHistory: async () => ({ event_infos: [] }),
        },
      }),
    },
  });
  const rows = await transition.getSharedGuestCameras();
  expect(inventory.mock.calls).toEqual([[], [home]]);
  expect(relations).toHaveBeenCalledTimes(1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ station_sn: "", device_channel: 0, permission: {}, baiamonte_read_only: true });
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest S380 archive inventory", {
    parentType: "s380", routeReported: true, channel: "reported",
  });
  expect(JSON.stringify([rows, mockLogger.info.mock.calls])).not.toMatch(/T8030FIXTURE001|Private station name|private-routing/);

  for (const [descriptors, status] of [
    [[{ ...station, device_sn: "T8030UNRELATED01" }], "missing"],
    [[{ ...station, device_type: 19 }], "type_unconfirmed"],
    [[{ ...station, house_id: "other-home" }], "scope_mismatch"],
    [[station, { ...station, device_type: 19 }], "ambiguous"],
  ] as const) {
    mockLogger.info.mockClear();
    relations.mockResolvedValueOnce({ devices: descriptors.map(device => ({ device })) });
    expect(await transition.getSharedGuestCameras()).toHaveLength(1);
    expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest S380 archive inventory", {
      parentType: status, routeReported: false, channel: "reported",
    });
  }

  mockLogger.info.mockClear();
  relations.mockResolvedValue({ devices: [] });
  inventory.mockResolvedValue({ devices: [camera, { ...camera, device_channel: 5 },
    { ...station, app_conn: "" }] });
  expect(await transition.getSharedGuestCameras()).toHaveLength(1);
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest S380 archive inventory", {
    parentType: "s380", routeReported: false, channel: "ambiguous",
  });

  mockLogger.info.mockClear();
  inventory.mockResolvedValue({ devices: [{ ...camera, parent_sn: "T8030UNRELATED01" }] });
  expect(await transition.getSharedGuestCameras()).toHaveLength(1);
  expect(mockLogger.info).not.toHaveBeenCalledWith("Separate Guest S380 archive inventory", expect.anything());
  expect(extraRequest).not.toHaveBeenCalled();
});

it("selects a still only from the newest matching saved local event", () => {
  const serial = "T8160FIXTURE001";
  const now = 1800000000;
  const local = { device_sn: serial, storage_type: 1, start_time: now - 120,
    thumb_path: "https://images.eufy.com/signed.png" };
  const other = { ...local, device_sn: "T8160FIXTURE002", start_time: now - 5 };
  const cloud = { ...local, storage_type: 2, start_time: now - 10 };
  expect(latestSharedLocalEvent({ event_infos: [other, cloud, local] }, serial, now)).toEqual({
    count: 1, received: 3, exact: 2, local: 1, arrayFound: true,
    cover: { time: now - 120, path: local.thumb_path },
  });
  const newerWithoutStill = { ...local, thumb_path: "", storage_type: "1", start_time: String(now - 60) };
  expect(latestSharedLocalEvent({ data: { event_infos: [local, newerWithoutStill] } }, serial, now)).toEqual({ count: 2, received: 2, exact: 2, local: 2, arrayFound: true });
  expect(latestSharedLocalEvent({ event_infos: [
    local,
    { ...newerWithoutStill, storage_path: "/retained/example" },
  ] }, serial, now)).toEqual({ count: 2, received: 2, exact: 2, local: 2, arrayFound: true, clipLocator: "local_reference" });
});

it("distinguishes a missing Guest event envelope from a verified empty array", () => {
  const now = 1796890500;
  expect(latestSharedLocalEvent({ data: { unexpected: [] } }, sharedGuest.device_sn, now).arrayFound).toBe(false);
  expect(latestSharedLocalEvent({ data: { event_infos: [] } }, sharedGuest.device_sn, now).arrayFound).toBe(true);
});

it("passes the discovered Guest Home selector along with the exact camera", async () => {
  const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  const call = jest.fn().mockResolvedValue({ result: { code: 0, data: [] }, identity: {} });
  Object.assign(api, {
    authToken: "fixture",
    hasValidSession: () => true,
    clusterHost: (service: string) => `app-${service}-us-pr.eufy.com`,
    callWithIdentity: call,
  });
  await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn, "guest-home")).resolves.toEqual([]);
  expect(call).toHaveBeenLastCalledWith(
    "app-event-us-pr.eufy.com", "/app/events/list",
    expect.objectContaining({ device_sns: [sharedGuest.device_sn], station_sns: [], house_id: "guest-home",
      id_type: 1, shared: true, exclude_guest: false, storage: 0, transaction: 0, categories: [], add_pns: [] }),
    expect.any(AbortSignal), "fixture", { category: "eufy_security" }, false, true,
  );
  await api.getGuestLocalEventHistory(sharedGuest.device_sn);
  expect(call.mock.lastCall?.[2]).not.toHaveProperty("house_id");
  expect(call.mock.lastCall?.[2].device_sns).toEqual([sharedGuest.device_sn]);
});

it("refuses redirects on the ordinary regional lookup but keeps one identity-recovery retry", async () => {
  const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  const keyExchange = jest.fn().mockResolvedValue({});
  const signedPost = jest.fn()
    .mockResolvedValueOnce({ code: 4404 })
    .mockResolvedValueOnce({ code: 0, data: [] });
  Object.assign(api, {
    isSecurityAppHost: () => false,
    clusterHost: () => "app-openapi-us-pr.eufy.com",
    keyExchange,
    signedPost,
  });
  const call = (api as unknown as { callWithIdentity: (...args: unknown[]) => Promise<{ result: { code: number } }> })
    .callWithIdentity.bind(api);
  const { result } = await call("app-event-us-pr.eufy.com", "/app/events/list", {}, undefined, undefined, {}, false, true);
  expect(result.code).toBe(0);
  expect(signedPost).toHaveBeenCalledTimes(2);
  expect(keyExchange.mock.calls.every(c => c[2] === true)).toBe(true);
  expect(signedPost.mock.calls.every(c => c[8] === true)).toBe(true);

  signedPost.mockReset().mockResolvedValue({ code: 4404 });
  keyExchange.mockClear();
  await call("app-event-us-pr.eufy.com", "/app/events/list", {}, undefined, undefined, {}, true);
  expect(signedPost).toHaveBeenCalledTimes(1);
  expect(signedPost.mock.calls[0][8]).toBe(true);
});

it.each([
  ["names a request field outside the old list", { code: 10000, msg: "Param exclude_guest invalid" },
    { vendorCode: 10000, field: "exclude_guest", reason: "invalid_input" }],
  ["keeps only fixed categories for alphabetic private values", { code: 10000, msg: "Invalid label PRIVATEALPHA for shared home Oak Lane" },
    { vendorCode: 10000, reason: "invalid_input" }],
  ["recognizes an explicit field and type error", { code: 10000, msg: "field:device_sns wrong type at label PRIVATEALPHA" },
    { vendorCode: 10000, field: "device_sns", reason: "type_mismatch" }],
  ["uses a fixed category on a long unclassified message", { code: 10000, msg: "privatealpha ".repeat(80) },
    { vendorCode: 10000, reason: "invalid_input" }],
  ["gives no reason text for other vendor codes", { code: 4404, msg: "Param storage invalid" },
    { vendorCode: 4404, field: "storage" }],
])("logs a fixed rejection summary that %s", async (_name, result, expected) => {
  const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  Object.assign(api, {
    authToken: "fixture",
    hasValidSession: () => true,
    clusterHost: (service: string) => `app-${service}-us-pr.eufy.com`,
    callWithIdentity: jest.fn().mockResolvedValue({ result, identity: {} }),
  });
  mockLogger.info.mockClear();
  await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn)).rejects.toThrow("rejected");
  expect(mockLogger.info).toHaveBeenCalledWith("Guest app event-list request rejected", expected);
  expect(JSON.stringify(mockLogger.info.mock.calls)).not.toMatch(/privatealpha|oak lane/i);
});

it("scopes the saved-event request to the discovered Home and filters unrelated cameras", async () => {
  const api = Object.create(HTTPApi.prototype) as HTTPApi;
  api.setSharedGuestHomes(new Map([[sharedGuest.device_sn, "guest-home"]]));
  const request = jest.fn(async () => ({ status: 200, data: { code: 0, data: "encrypted" } }));
  Object.assign(api, {
    makePostRequest: request,
    decryptAPIData: () => [{ device_sn: "OTHER" }, { device_sn: sharedGuest.device_sn, start_time: 1796890500 }],
  });
  const start = new Date(1796890000000);
  const end = new Date(1796890600000);
  const events = await api.getHistoryEvents(start, end, { deviceSN: sharedGuest.device_sn });
  expect(request).toHaveBeenCalledWith(undefined, expect.objectContaining({
    house_id: "guest-home", device_sn: sharedGuest.device_sn, shared: true, exclude_guest: false,
  }));
  expect(events).toEqual([{ device_sn: sharedGuest.device_sn, start_time: 1796890500 }]);
});


it("gives shared-only cameras no writable properties or camera commands", async () => {
  const raw = translateSharedGuestCamera(sharedGuest, "guest-home")!;
  const device = await Camera.getInstance({} as never, raw, {} as never);
  expect(device.isCamera()).toBe(true);
  expect(device.getStationSerial()).toBe("");
  expect(device.getCommands()).toEqual([]);
  expect(device.getPropertiesMetadata()[PropertyName.DeviceEnabled]?.writeable).toBe(false);
  expect(Object.values(device.getPropertiesMetadata()).some((property) => property.writeable)).toBe(false);
});


it("uses every verified Guest camera of the matching S380 in one date query", async () => {
  const transition = new MegaTransition(host);
  const probe = jest.spyOn(guestCatalog, "probeGuestS380Catalog").mockResolvedValue({ key: "issued", catalog: "target_not_found" });
  const parent = "T8030FIXTURE001";
  const camera = { ...sharedGuest, device_sn: "T8160FIXTURE001", station_sn: parent, device_channel: 4 };
  const second = { ...camera, device_sn: "T8160FIXTURE002", device_name: "second fixture" };
  const elsewhere = { ...second, device_sn: "T8160FIXTURE003", station_sn: "T8030FIXTURE002" };
  const station = { device_sn: parent, device_type: 18, p2p_did: "fixture-did", app_conn: "fixture-route",
    member: { member_type: 0, member_user_id: "fixture-guest", admin_user_id: "fixture-selector" } };
  const client = {
    getSharedHomeScopesDecrypted: async () => ({ house_infos: [{ house_id: "fixture-home" }] }),
    getSharedHomeInventoryDecrypted: async (home?: string) => home ? {} : ({ devices: [camera, second, elsewhere, station] }),
    getDeviceRelationsDecrypted: async () => ({ devices: [] }),
    isAuthenticatedMember: (member: unknown) => member === "fixture-guest",
    getGuestLocalEventHistory: jest.fn(),
  };
  const catalogMinute = { startDate: "20261211", endDate: "20261212", targetMinute: Date.parse("2026-12-11T12:32:00Z") };
  Object.assign(transition, {
    guestProfile: { getClient: async () => ({ client, catalogMinute, camera: camera.device_name.toLowerCase() }) },
  });
  try {
    expect(await transition.getSharedGuestCameras()).toHaveLength(1);
    expect(await transition.getSharedGuestCameras()).toHaveLength(1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(client, expect.objectContaining({
      stationSerial: parent, cameraSerial: camera.device_sn, memberType: 0, memberUserId: "fixture-guest",
    }), { ...catalogMinute, cameras: [camera.device_sn, second.device_sn] });
    expect(client.getGuestLocalEventHistory).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest S380 date catalog",
      expect.objectContaining({ cameras: 2, partialHomeInventory: true }));
  } finally {
    probe.mockRestore();
  }
});

it("reports which account forms the Guest HomeBase membership carries, without identifiers", async () => {
  const transition = new MegaTransition(host);
  const observe = jest.spyOn(guestPush, "observeGuestSavedPush").mockResolvedValue({
    status: "observation_window_ended", registrationCompleted: true, listenerStayedConnected: true, notificationArrived: false,
  });
  const parent = "T8030FIXTURE001";
  const camera = { ...sharedGuest, device_sn: "T8160FIXTURE001", station_sn: parent, device_channel: 4 };
  const station = { device_sn: parent, device_type: 18, p2p_did: "fixture-did", app_conn: "fixture-route",
    member: { member_type: 0, member_user_id: "fixture-guest", admin_user_id: "fixture-selector", short_user_id: "fixture-short" } };
  const client = {
    getSharedHomeScopesDecrypted: async () => ({ house_infos: [{ house_id: "fixture-home" }] }),
    getSharedHomeInventoryDecrypted: async (home?: string) => home ? {} : ({ devices: [camera, station] }),
    getDeviceRelationsDecrypted: async () => ({ devices: [] }),
    isAuthenticatedMember: (member: unknown) => member === "fixture-guest",
    getGuestLocalEventHistory: jest.fn(),
  };
  Object.assign(transition, {
    guestProfile: { getClient: async () => ({
      client, camera: camera.device_name.toLowerCase(),
      savedPushProbe: { binding: "fixture", minutes: 10, claimSavedDownload: async () => true },
    }) },
  });
  const { InternalLogger, LogLevel, rootMainLogger, setLoggingLevel } =
    jest.requireActual<typeof import("../../logging")>("../../logging");
  const previousLogger = InternalLogger.logger;
  const info = jest.fn();
  const discard = jest.fn();
  InternalLogger.logger = { trace: discard, debug: discard, info, warn: discard, error: discard };
  setLoggingLevel("main", LogLevel.Info);
  mockLogger.info.mockImplementation((line, ...args) => rootMainLogger.info(line, ...args));
  try {
    expect(await transition.getSharedGuestCameras()).toHaveLength(1);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("Separate Guest S380 account forms"), {
      selectorPresent: true, selectorDiffers: true, shortIdPresent: true,
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/fixture-(guest|selector|short)/);
  } finally {
    mockLogger.info.mockReset();
    setLoggingLevel("main", LogLevel.Off);
    InternalLogger.logger = previousLogger;
    observe.mockRestore();
  }
});

it("runs the classic Guest cloud probe once without publishing the returned evidence", async () => {
  const transition = new MegaTransition(host);
  const local = { device_sn: sharedGuest.device_sn, storage_type: 1,
    start_time: Math.trunc(Date.now() / 1000) - 30, thumb_path: "https://images.eufy.com/private.jpg" };
  const client = {
    getSharedHomeScopesDecrypted: async () => ({ house_infos: [] }),
    getSharedHomeInventoryDecrypted: async () => ({ devices: [sharedGuest] }),
    getDeviceRelationsDecrypted: async () => ({ devices: [] }),
    probeGuestClassicVideoEvents: jest.fn().mockResolvedValue({
      status: 200, vendorCode: 0, envelope: "rows", rows: [local, { ...local, device_sn: "OTHER" }],
    }),
    getGuestLocalEventHistory: jest.fn(),
  };
  Object.assign(transition, {
    guestProfile: { getClient: async () => ({ client, classicVideoProbe: true, camera: sharedGuest.device_name.toLowerCase() }) },
  });
  expect((await transition.getSharedGuestCameras())[0].cover_path).toBe("");
  await transition.getSharedGuestCameras();
  expect(client.probeGuestClassicVideoEvents).toHaveBeenCalledTimes(1);
  expect(client.getGuestLocalEventHistory).not.toHaveBeenCalled();
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest classic video history",
    expect.objectContaining({ received: 2, arrayFound: true, exact: 1, local: 1, count: 1, hasStill: true }));
  expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain("private.jpg");
});


it("does not retry the regional catalog after a vendor identity rejection", async () => {
  const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  const identity = {};
  const exchange = jest.fn().mockResolvedValue(identity);
  const post = jest.fn().mockResolvedValue({ code: 4404, msg: "identity rejected" });
  Object.assign(api, {
    authToken: "guest-fixture",
    hasValidSession: () => true,
    clusterHost: (service: string) => `app-${service}-us-pr.eufy.com`,
    keyExchange: exchange,
    signedPost: post,
  });
  await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn, "guest-home", true, "T8030FIXTURE001")).rejects.toThrow("rejected");
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(exchange).toHaveBeenCalledWith("app-openapi-us-pr.eufy.com", expect.any(AbortSignal), true);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("app-event-us-pr.eufy.com", "/app/events/list",
    expect.objectContaining({ device_sns: [sharedGuest.device_sn], station_sns: ["T8030FIXTURE001"], house_id: "HOUSEID_ALL_DEVICE" }),
    identity, undefined, expect.any(AbortSignal), "guest-fixture", { category: "eufy_security" }, true);
});

it("runs the regional Guest check once and does not publish evidence or resume polling when disarmed", async () => {
  const transition = new MegaTransition(host);
  const local = { device_sn: sharedGuest.device_sn, storage_type: 1,
    start_time: Math.trunc(Date.now() / 1000) - 30, thumb_path: "https://images.eufy.com/private.jpg" };
  const client = {
    getSharedHomeScopesDecrypted: async () => ({ house_infos: [] }),
    getSharedHomeInventoryDecrypted: async () => ({ devices: [{ ...sharedGuest, station_sn: "T8030FIXTURE001" }] }),
    getDeviceRelationsDecrypted: async () => ({ devices: [{ device: { device_sn: "T8030FIXTURE001", device_type: 18 } }] }),
    getGuestLocalEventHistory: jest.fn().mockResolvedValue({ event_infos: [local] }),
  };
  let armed = true;
  Object.assign(transition, {
    guestProfile: { getClient: async () => ({ client, regionalHistoryProbe: armed, camera: sharedGuest.device_name.toLowerCase() }) },
  });
  expect((await transition.getSharedGuestCameras())[0].cover_path).toBe("");
  await transition.getSharedGuestCameras();
  armed = false;
  await transition.getSharedGuestCameras();
  expect(client.getGuestLocalEventHistory).toHaveBeenCalledTimes(1);
  expect(client.getGuestLocalEventHistory).toHaveBeenCalledWith(sharedGuest.device_sn, undefined, true, "T8030FIXTURE001");
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest saved-event history",
    expect.objectContaining({ probe: true, stationScoped: true, exact: 1, local: 1, count: 1, hasStill: true }));
  expect(JSON.stringify(mockLogger.info.mock.calls)).not.toMatch(/private\.jpg|T8030FIXTURE001/);
});


it("changes only station_sns compared with the previous one-shot regional request payload", async () => {
  const now = jest.spyOn(Date, "now").mockReturnValue(1797019200000);
  try {
    const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
    const call = jest.fn().mockResolvedValue({ result: { code: 10000 }, identity: {} });
    Object.assign(api, {
      authToken: "guest-fixture",
      hasValidSession: () => true,
      clusterHost: (service: string) => `app-${service}-us-pr.eufy.com`,
      callWithIdentity: call,
    });
    await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn, "HOUSEID_ALL_DEVICE")).rejects.toThrow("rejected");
    await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn, undefined, true, "T8030FIXTURE001")).rejects.toThrow("rejected");
    expect(call).toHaveBeenCalledTimes(2);
    const [normal, probe] = call.mock.calls;
    expect(normal[2]).toMatchObject({ house_id: "HOUSEID_ALL_DEVICE", station_sns: [], transaction: 0 });
    expect(probe[2]).toEqual({ ...normal[2], station_sns: ["T8030FIXTURE001"] });
    expect(probe.slice(0, 2)).toEqual(normal.slice(0, 2));
    expect(probe.slice(4)).toEqual([...normal.slice(4, 6), true, true]);
    expect(normal.slice(6)).toEqual([false, true]);
  } finally {
    now.mockRestore();
  }
});


it.each([
  ["missing descriptor", "T8030FIXTURE001", undefined, []],
  ["wrong type", "T8030FIXTURE001", undefined, [{ device_sn: "T8030FIXTURE001", device_type: 19 }]],
  ["conflicting parent references", "T8030FIXTURE001", "T8030FIXTURE002",
    [{ device_sn: "T8030FIXTURE001", device_type: 18 }]],
  ["conflicting parent types", "T8030FIXTURE001", undefined,
    [{ device_sn: "T8030FIXTURE001", device_type: 18 }, { device_sn: "T8030FIXTURE001", device_type: 19 }]],
  ["different Home", "T8030FIXTURE001", undefined,
    [{ device_sn: "T8030FIXTURE001", device_type: 18, house_id: "other-home" }]],
  ["self-reference", sharedGuest.device_sn, undefined, []],
])("never sends a regional request with an unverified parent: %s", async (_case, station_sn, parent_sn, descriptors) => {
  const transition = new MegaTransition(host);
  const camera = { ...sharedGuest, station_sn, parent_sn, house_id: "fixture-home" };
  const client = {
    getSharedHomeScopesDecrypted: async () => ({ house_infos: [] }),
    getSharedHomeInventoryDecrypted: async () => ({ devices: [camera] }),
    getDeviceRelationsDecrypted: async () => ({ devices: descriptors.map(device => ({ device })) }),
    getGuestLocalEventHistory: jest.fn(),
    getGuestStationConnectionKey: jest.fn(),
  };
  Object.assign(transition, {
    guestProfile: { getClient: async () => ({ client, regionalHistoryProbe: true, camera: camera.device_name.toLowerCase() }) },
  });
  const rows = await transition.getSharedGuestCameras();
  await transition.getSharedGuestCameras();
  expect(rows[0]).toMatchObject({ station_sn: "", baiamonte_read_only: true });
  expect(client.getGuestLocalEventHistory).not.toHaveBeenCalled();
  expect(client.getGuestStationConnectionKey).not.toHaveBeenCalled();
  expect(mockLogger.info).toHaveBeenCalledWith("Separate Guest saved-event history",
    expect.objectContaining({ probe: true, status: "unavailable", outcome: "parent_unverified" }));
});

it.each([undefined, "", "invalid!", sharedGuest.device_sn])("requires a valid non-camera station filter: %s", async station => {
  const api = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  const call = jest.fn();
  Object.assign(api, { callWithIdentity: call });
  await expect(api.getGuestLocalEventHistory(sharedGuest.device_sn, undefined, true, station)).rejects.toThrow("discovered S380");
  expect(call).not.toHaveBeenCalled();
});
