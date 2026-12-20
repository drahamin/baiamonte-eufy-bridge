import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { P2PClientProtocol } from "../../p2p/session";
import { CommandType } from "../../p2p/types";
import { probeGuestS380Catalog } from "../guestS380Catalog";
import { MegaHTTPApi } from "../megaApi";
import { observeGuestSavedPush } from "../guestSavedPushProbe";
import { PushNotificationService } from "../../push/service";

jest.mock("../../p2p/session", () => ({
  P2PClientProtocol: jest.fn(),
  P2P_CONNECTION_TIMEOUT_MS: 45_000,
  S380_GUEST_CATALOG_CHANNEL: 255,
  S380_GUEST_DATE_CHANNEL: 0,
}));

jest.mock("../../push/service", () => ({
  PushNotificationService: { initialize: jest.fn() },
}));

const target = {
  stationSerial: "T8030FIXTURE001", cameraSerial: "T8160FIXTURE001", channel: 2,
  p2pDid: "fixture-p2p-id", cloudRoute: "fixture-route", memberUserId: "guest-fixture", memberType: 0,
  cipherSelector: "station-cipher-fixture",
};
const key = { key: "fixture-connection-key", expires: Date.now() + 120_000 };
const record = {
  station_sn: target.stationSerial, device_sn: target.cameraSerial,
  history: { write_status: 1, frame_num: 120, storage_path: "/zx/emmcdata/Camera02/202612/20261210155900/20261210155900.zxvideo" },
};
const client = () => ({
  getGuestStationConnectionKey: jest.fn<Promise<typeof key | undefined>, [string, string?]>().mockResolvedValue(key),
  isAuthenticatedMember: jest.fn((user: unknown) => user === target.memberUserId),
  getSecurityCiphers: jest.fn(),
});

beforeEach(() => jest.clearAllMocks());

it.each([0, -104])("observes one saved-file request and reports the exact command result %i", async (code) => {
  const path = "/zx/hdd_data9/Camera02/202612/20261215103211/20261215103211.zxvideo";
  const send = jest.fn((request, customData) => {
    session.emit("command", { command_type: request.commandType, channel: request.channel, return_code: code, customData });
    if (code !== 0) return;
    session.emit("download started", target.channel, {}, Readable.from([Buffer.alloc(24)]), Readable.from([]));
    session.emit("guest saved download end");
  });
  const session = Object.assign(new EventEmitter(), {
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
    connect: jest.fn(), isConnected: () => true, hasAuthenticatedGuestCatalogSession: () => true,
    dispose: jest.fn(), sendCommandWithString: send, sendCommandWithStringPayload: jest.fn(),
  });
  jest.mocked(P2PClientProtocol).mockImplementationOnce(() => session as unknown as P2PClientProtocol);
  const result = await probeGuestS380Catalog(client() as unknown as MegaHTTPApi, target, undefined,
    { path, signal: new AbortController().signal });
  expect(result.saved).toEqual(code === 0
    ? { outcome: "media_and_end_marker", commandCode: 0, videoBytes: 24, endMarker: true }
    : { outcome: "command_rejected", commandCode: code, videoBytes: 0, endMarker: false });
  expect(JSON.stringify(result)).not.toContain(path);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith({
    commandType: CommandType.CMD_DOWNLOAD_VIDEO, channel: target.channel, strValue: path, strValueSub: target.memberUserId,
  }, expect.any(Object));
  expect(session.sendCommandWithStringPayload).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledTimes(1);
});

it.each([
  [0, "media_and_end_marker"],
  [-104, "command_rejected"],
  [undefined, "acknowledgment_missing"],
] as const)("requires the correlated saved-download acknowledgment after media drains (%s)", async (code, outcome) => {
  const path = "/zx/emmcdata/Camera02/202612/20261215103211/20261215103211.zxvideo";
  const onMedia = jest.fn();
  const send = jest.fn((request, customData) => {
    const video = Readable.from([Buffer.alloc(24)]);
    session.emit("download started", target.channel, {}, video, Readable.from([]));
    session.emit("guest saved download end");
    video.once("end", () => {
      session.emit("command", { command_type: request.commandType, channel: request.channel, return_code: 0, customData: {} });
      if (code === undefined) {
        session.emit("close");
      } else {
        session.emit("command", { command_type: request.commandType, channel: request.channel, return_code: code, customData });
      }
    });
  });
  const session = Object.assign(new EventEmitter(), {
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
    connect: jest.fn(), isConnected: () => true, hasAuthenticatedGuestCatalogSession: () => true,
    dispose: jest.fn(), sendCommandWithString: send, sendCommandWithStringPayload: jest.fn(),
  });
  jest.mocked(P2PClientProtocol).mockImplementationOnce(() => session as unknown as P2PClientProtocol);
  const result = await probeGuestS380Catalog(client() as unknown as MegaHTTPApi, target, undefined,
    { path, signal: new AbortController().signal, onMedia });
  expect(result.saved).toEqual({ outcome, commandCode: code, videoBytes: 24, endMarker: true });
  expect(JSON.stringify(result)).not.toContain(path);
  if (code === 0) expect(onMedia).toHaveBeenCalledWith({ video: Buffer.alloc(24), audio: Buffer.alloc(0), metadata: {} });
  else expect(onMedia).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(session.sendCommandWithStringPayload).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledTimes(1);
});

describe("saved-download account label", () => {
  const path = "/zx/hdd_data9/Camera02/202612/20261215103211/20261215103211.zxvideo";
  const run = async (accountLabel?: string, mega = client()) => {
    const send = jest.fn((request, customData) => {
      session.emit("command", { command_type: request.commandType, channel: request.channel, return_code: -104, customData });
    });
    const session = Object.assign(new EventEmitter(), {
      getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
      connect: jest.fn(), isConnected: () => true, hasAuthenticatedGuestCatalogSession: () => true,
      dispose: jest.fn(), sendCommandWithString: send, sendCommandWithStringPayload: jest.fn(),
    });
    jest.mocked(P2PClientProtocol).mockImplementationOnce(() => session as unknown as P2PClientProtocol);
    const result = await probeGuestS380Catalog(mega as unknown as MegaHTTPApi,
      { ...target, ...(accountLabel === undefined ? {} : { accountLabel }) }, undefined, { path, signal: new AbortController().signal });
    return { result, send, mega };
  };

  it("names the selector to the station session and in the one download command", async () => {
    const { result, send } = await run(target.cipherSelector);
    expect(jest.mocked(P2PClientProtocol).mock.calls[0][0]).toMatchObject({ member: { admin_user_id: target.cipherSelector } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      commandType: CommandType.CMD_DOWNLOAD_VIDEO, strValue: path, strValueSub: target.cipherSelector,
    }), expect.any(Object));
    expect(result.saved).toMatchObject({ outcome: "command_rejected", commandCode: -104 });
  });

  it("keeps the membership check and cipher lookup on the Guest identity", async () => {
    const mega = client();
    mega.getSecurityCiphers.mockResolvedValue({ 7: { cipher_id: 7, private_key: "fixture-cipher" } });
    await run(target.cipherSelector, mega);
    const [, api] = jest.mocked(P2PClientProtocol).mock.calls[0];
    await expect(api.getCipher(7, target.cipherSelector!, target.stationSerial, "rsa")).resolves.toMatchObject({ private_key: "fixture-cipher" });
    await expect(api.getCipher(7, target.memberUserId as string, target.stationSerial, "rsa")).resolves.toMatchObject({ private_key: "" });
    expect(mega.isAuthenticatedMember).toHaveBeenCalledWith(target.memberUserId);
    const unverified = client();
    await expect(probeGuestS380Catalog(unverified as unknown as MegaHTTPApi,
      { ...target, memberUserId: "other-account", accountLabel: target.cipherSelector }, undefined,
      { path, signal: new AbortController().signal })).resolves.toMatchObject({ catalog: "station_membership_unverified" });
  });

  it.each([undefined, "", "bad label!", "x".repeat(129)])("falls back to the Guest id for label %p", async label => {
    const { send } = await run(label);
    expect(jest.mocked(P2PClientProtocol).mock.calls[0][0]).toMatchObject({ member: { admin_user_id: target.memberUserId } });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ strValueSub: target.memberUserId }), expect.any(Object));
  });

  it("does not apply the label to a catalog read", async () => {
    const session = Object.assign(new EventEmitter(), {
      getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
      connect: jest.fn(async () => undefined), dispose: jest.fn(async () => undefined),
      isConnected: () => true, isConnecting: () => false, hasAuthenticatedGuestCatalogSession: () => true,
      sendCommandWithStringPayload: jest.fn(({ value }) => {
        session.emit("database query local", 0, [record], JSON.parse(value).payload.transaction);
      }),
    });
    jest.mocked(P2PClientProtocol).mockImplementationOnce(() => session as unknown as P2PClientProtocol);
    await expect(probeGuestS380Catalog(client() as unknown as MegaHTTPApi,
      { ...target, accountLabel: target.cipherSelector })).resolves.toEqual({ key: "issued", catalog: "finalized_record_found" });
    expect(jest.mocked(P2PClientProtocol).mock.calls[0][0]).toMatchObject({ member: { admin_user_id: target.memberUserId } });
    expect(JSON.parse(session.sendCommandWithStringPayload.mock.calls[0][0].value)).toMatchObject({ account_id: target.memberUserId });
  });
});

it("asks only for the exact station key and stops on a missing key or unverified station membership", async () => {
  const mega = client();
  mega.getGuestStationConnectionKey.mockResolvedValueOnce(undefined);
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target)).toEqual({ key: "not_issued" });
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, { ...target, memberType: undefined })).toEqual({
    key: "issued", catalog: "station_membership_unverified",
  });
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, { ...target, cipherSelector: undefined })).toEqual({
    key: "issued", catalog: "cipher_selector_missing",
  });
  expect(mega.getGuestStationConnectionKey.mock.calls).toEqual([
    [target.stationSerial, undefined], [target.stationSerial, undefined], [target.stationSerial, undefined],
  ]);
  expect(P2PClientProtocol).not.toHaveBeenCalled();
});

it("accepts a key only for the single requested station under an active session", async () => {
  const mega = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
  const call = jest.fn();
  Object.assign(mega, { hasValidSession: () => true, callDecrypted: call });
  const row = { device_sn: target.stationSerial, dsk_key: key.key, expiration: Math.floor(key.expires / 1000) };
  call.mockResolvedValueOnce({ device_dsks: [row] });
  expect(await mega.getGuestStationConnectionKey(target.stationSerial)).toEqual({
    key: key.key, expires: row.expiration * 1000,
  });
  expect(call).toHaveBeenCalledWith("devicerelation", "/app/devicerelation/get_dsk_keys", {
    device_dsks: [{ device_sn: target.stationSerial, category: "eufy_security", invalid_dsk: "" }],
    invalid_dsks: { [target.stationSerial]: "" }, station_sns: [target.stationSerial],
  });
  for (const device_dsks of [[{ ...row, device_sn: target.cameraSerial }], [row, row], [{ ...row, enabled: false }]]) {
    call.mockResolvedValueOnce({ device_dsks });
    expect(await mega.getGuestStationConnectionKey(target.stationSerial)).toBeUndefined();
  }
  Object.assign(mega, { hasValidSession: () => false });
  call.mockClear();
  expect(await mega.getGuestStationConnectionKey(target.stationSerial)).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
});

it.each([
  [[record], "finalized_record_found"],
  [[{ ...record, device_sn: "T8160UNRELATED01" }], "response_scope_mismatch"],
  [[{ ...record, station_sn: "T8030UNRELATED01" }], "response_scope_mismatch"],
  [[{ ...record, history: { ...record.history, storage_path: record.history.storage_path.replace("Camera02", "Camera03") } }], "no_finalized_record"],
  [[], "empty"],
])("checks only the correlated, finalized and scoped catalog response", async (rows, catalog) => {
  const mega = client();
  const session = Object.assign(new EventEmitter(), {
    connect: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
    isConnected: () => true,
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 3 }),
    hasAuthenticatedGuestCatalogSession: () => true,
    sendCommandWithStringPayload: jest.fn(({ value }) => {
      const transaction = JSON.parse(value).payload.transaction;
      session.emit("database query local", 0, [], "stale");
      session.emit("database query local", 0, rows, transaction);
    }),
  });
  jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target)).toEqual({ key: "issued", catalog });
  expect(session.sendCommandWithStringPayload).toHaveBeenCalledTimes(1);
  const [{ commandType, value, channel }] = session.sendCommandWithStringPayload.mock.calls[0];
  expect(commandType).toBe(CommandType.CMD_SET_PAYLOAD);
  expect(channel).toBe(255);
  expect(JSON.parse(value)).toMatchObject({
    account_id: target.memberUserId,
    cmd: CommandType.CMD_DATABASE,
    mChannel: 255,
    payload: { cmd: CommandType.CMD_DATABASE_QUERY_LOCAL, table: "history_record_info",
      payload: { device_info: [{ device_sn: target.cameraSerial }], storage_cloud: 1 } },
  });
  expect(session.listenerCount("database query local")).toBe(0);
  expect(session.listenerCount("command")).toBe(0);
  expect(session.dispose).toHaveBeenCalledTimes(1);
});

it("preserves the scoped command response and peer close reason", async () => {
  const mega = client();
  const session = Object.assign(new EventEmitter(), {
    connect: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
    isConnected: () => true,
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 3 }),
    hasAuthenticatedGuestCatalogSession: () => true,
    sendCommandWithStringPayload: jest.fn((_packet, customData) => {
      session.emit("command", { command_type: CommandType.CMD_DATABASE, channel: 255, return_code: -104 });
      session.emit("command", { command_type: CommandType.CMD_DATABASE, channel: 255, return_code: 0, customData });
      session.emit("close", "peer-closed");
    }),
  });
  jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target)).toEqual({
    key: "issued", catalog: "station_closed", closeReason: "peer-closed", catalogCommandCode: 0,
  });
  expect(session.sendCommandWithStringPayload).toHaveBeenCalledTimes(1);
  expect(session.listenerCount("command")).toBe(0);
});

it("allows late peer discovery and gives gateway authentication its own deadline", async () => {
  jest.useFakeTimers();
  try {
    const mega = client();
    const started = Date.now();
    const session = Object.assign(new EventEmitter(), {
      connect: jest.fn(async () => undefined),
      dispose: jest.fn(async () => undefined),
      isConnected: () => Date.now() - started >= 42_000,
      isConnecting: () => Date.now() - started < 42_000,
      hasAuthenticatedGuestCatalogSession: () => Date.now() - started >= 49_000,
      getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 3 }),
      sendCommandWithStringPayload: jest.fn(({ value }) => {
        session.emit("database query local", 0, [record], JSON.parse(value).payload.transaction);
      }),
    });
    jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
    const result = probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target);
    await jest.advanceTimersByTimeAsync(45_000);
    expect(session.sendCommandWithStringPayload).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(await result).toEqual({ key: "issued", catalog: "finalized_record_found" });
    expect(session.sendCommandWithStringPayload).toHaveBeenCalledTimes(1);
    expect(session.dispose).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  [false, 45_000, "peer_connection_failed", "no_reply"],
  [true, 15_000, "station_authentication_unverified", "session_key_missing"],
])("reports the stopping stage and disposes a failed connection", async (connected, duration, catalog, gateway) => {
  jest.useFakeTimers();
  try {
    const mega = client();
    const progress = { cloudRouteCount: 3, relay: "lookup_acknowledged", gateway };
    const session = {
      connect: jest.fn(async () => undefined),
      dispose: jest.fn(async () => undefined),
      isConnected: () => connected,
      isConnecting: () => !connected,
      hasAuthenticatedGuestCatalogSession: () => false,
      getGuestCatalogConnectionProgress: () => progress,
      sendCommandWithStringPayload: jest.fn(),
    };
    jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
    const result = probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target);
    await jest.advanceTimersByTimeAsync(duration);
    expect(await result).toEqual({
      key: "issued", catalog, progress: connected ? { ...progress, cipherLookup: "not_requested" } : progress,
    });
    expect(session.sendCommandWithStringPayload).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it("looks up the exact gateway cipher in the station's namespace using only the Guest client", async () => {
  const mega = client();
  mega.getSecurityCiphers.mockResolvedValue({ 7: { cipher_id: 7, private_key: "fixture-cipher" } });
  const session = {
    connect: jest.fn(async () => {
      const [, api] = jest.mocked(P2PClientProtocol).mock.calls[0];
      await expect(api.getCipher(7, target.memberUserId, target.stationSerial, "rsa")).resolves.toMatchObject({
        cipher_id: 7, private_key: "fixture-cipher",
      });
      await expect(api.getCipher(7, "different-account", target.stationSerial, "rsa")).resolves.toMatchObject({
        private_key: "",
      });
    }),
    dispose: jest.fn(async () => undefined),
    isConnected: () => false,
    isConnecting: () => false,
    hasAuthenticatedGuestCatalogSession: () => false,
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 3 }),
    sendCommandWithStringPayload: jest.fn(),
  };
  jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
  await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target);
  expect(mega.getSecurityCiphers).toHaveBeenCalledTimes(1);
  expect(mega.getSecurityCiphers).toHaveBeenCalledWith([7], target.cipherSelector, target.stationSerial, "rsa", "station_sn");
  expect(session.sendCommandWithStringPayload).not.toHaveBeenCalled();
});


const dateScope = {
  startDate: "20261211", endDate: "20261212", targetMinute: Date.parse("2026-12-11T12:32:00Z"),
  cameras: [target.cameraSerial, "T8160FIXTURE002"],
};
const dateFolder = "/zx/hdd_data0/Camera02/202612/20261211073215/";
const dateRecording = {
  device_sn: target.cameraSerial, station_sn: target.stationSerial,
  start_time: new Date("2026-12-11T12:32:15Z"), end_time: new Date("2026-12-11T12:32:30Z"),
  frame_num: 100, folder_size: 100_000, storage_path: dateFolder + "20261211073215.zxvideo",
  thumb_path: dateFolder + "snapshort.jpg",
};
it.each([
  [[dateRecording], "target_clip_and_thumbnail_found"],
  [[{ ...dateRecording, thumb_path: "/other/snapshort.jpg" }], "target_clip_found"],
  [[{ ...dateRecording, device_sn: "T8160UNRELATED01" }], "response_scope_mismatch"],
  [[{ ...dateRecording, station_sn: "T8030UNRELATED01" }], "response_scope_mismatch"],
  [[dateRecording, dateRecording], "ambiguous_target"],
  [[{ ...dateRecording, storage_path: undefined }], "target_not_found"],
  [[{ ...dateRecording, device_sn: dateScope.cameras[1] }], "target_not_found"],
])("checks a correlated date page against the Guest list and target minute", async (rows, catalog) => {
  const mega = client();
  const session = Object.assign(new EventEmitter(), {
    connect: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
    isConnected: () => true,
    getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
    hasAuthenticatedGuestCatalogSession: () => true,
    sendCommandWithStringPayload: jest.fn(({ value }) => {
      const transaction = JSON.parse(value).payload.transaction;
      session.emit("database query by date", 0, [], "different");
      session.emit("database query by date", 0, rows, transaction);
    }),
  });
  jest.mocked(P2PClientProtocol).mockReturnValue(session as unknown as P2PClientProtocol);
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target, dateScope)).toMatchObject({
    key: "issued", catalog,
  });
  expect(session.sendCommandWithStringPayload).toHaveBeenCalledTimes(1);
  const [{ commandType, value, channel }] = session.sendCommandWithStringPayload.mock.calls[0];
  expect(commandType).toBe(CommandType.CMD_SET_PAYLOAD);
  expect(channel).toBe(0);
  expect(JSON.parse(value)).toMatchObject({
    account_id: target.memberUserId, cmd: CommandType.CMD_DATABASE, mChannel: 0,
    payload: { cmd: CommandType.CMD_DATABASE_QUERY_BY_DATE, table: "history_record_info",
      payload: { device_info: dateScope.cameras.map(device_sn => ({ device_sn })),
        start_date: dateScope.startDate, end_date: dateScope.endDate } },
  });
  expect(session.dispose).toHaveBeenCalledTimes(1);
});
it.each([[], ["T8160UNRELATED01"], [target.cameraSerial, target.cameraSerial]])(
  "fails closed on missing, mismatched or duplicate date scope (%j)", async (...cameras) => {
    const mega = client();
    expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target, {
      ...dateScope, cameras: cameras as string[],
    })).toEqual({ key: "invalid_camera_scope" });
    expect(mega.getGuestStationConnectionKey).not.toHaveBeenCalled();
  }
);


it("keeps the registered push socket open while a separate Guest HomeBase session reads and closes", async () => {
  const mega = Object.assign(client(), {
    hasValidSession: () => true,
    registerGuestSavedPushToken: jest.fn().mockResolvedValue({ stage: "security_check", status: "registered" }),
  });
  const push = Object.assign(new EventEmitter(), {
    open: jest.fn().mockResolvedValue({}),
    close: jest.fn(),
  });
  jest.mocked(PushNotificationService.initialize).mockResolvedValue(push as unknown as PushNotificationService);
  const onRegistered = jest.fn();
  const onNotification = jest.fn();
  const controller = new AbortController();
  const exact = { camera: target.cameraSerial, station: target.stationSerial, channel: target.channel };
  const observation = observeGuestSavedPush(mega as unknown as MegaHTTPApi, exact, () => false, controller.signal,
    { minutes: 60, onRegistered, onNotification });
  try {
    await Promise.resolve();
    push.emit("connect", "fixture-notification-key");
    await Promise.resolve();
    expect(onRegistered).toHaveBeenCalledTimes(1);
    const catalog = Object.assign(new EventEmitter(), {
      connect: jest.fn(async () => undefined),
      dispose: jest.fn(async () => undefined),
      isConnected: () => true,
      getGuestCatalogConnectionProgress: () => ({ cloudRouteCount: 1 }),
      hasAuthenticatedGuestCatalogSession: () => true,
      sendCommandWithStringPayload: jest.fn(({ value }) => {
        const transaction = JSON.parse(value).payload.transaction;
        catalog.emit("database query by date", 0, [dateRecording], transaction);
      }),
    });
    jest.mocked(P2PClientProtocol).mockReturnValue(catalog as unknown as P2PClientProtocol);
    await expect(probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target, dateScope)).resolves.toMatchObject({
      catalog: "target_clip_and_thumbnail_found",
    });
    expect(catalog.dispose).toHaveBeenCalledTimes(1);
    expect(push.close).not.toHaveBeenCalled();
    push.emit("message", { device_sn: exact.camera, station_sn: exact.station, channel: exact.channel, event_time: Date.now() });
    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(mega.registerGuestSavedPushToken).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
    await observation;
  }
});
