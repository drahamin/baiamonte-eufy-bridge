import { buildCommandHeader } from "../utils";
import { P2PClientProtocol } from "../session";
import { CommandType, EncryptionType, FilterStorageType, InternalP2PCommandType, P2PDataType } from "../types";

const protocol = (): any => {
  const p = Object.create(P2PClientProtocol.prototype) as any;
  Object.assign(p, {
    rawStation: { station_sn: "T8171TEST", p2p_did: "p2p", member: { admin_user_id: "account" } },
    deviceSNs: { 0: { sn: "T8171TEST" }, 2: { sn: "attached-camera" } },
    gatewayCipherId: 0,
    encryption: EncryptionType.LEVEL_1,
    p2pKey: Buffer.alloc(16, 7),
    clearCommandCount: 0,
    seqNumber: 0,
    p2pDataSeqNumber: 0,
    MAX_COMMAND_QUEUE_TIMEOUT: 10000,
    MAX_SEQUENCE_NUMBER: 65535,
    MAX_AKNOWLEDGE_TIMEOUT: 10000,
    RESEND_NOT_ACKNOWLEDGED_COMMAND: 10000,
    messageStates: new Map(),
    p2pSeqMapping: new Map(),
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn(),
  });
  return p;
};

const send = (p: any, command: number, channel = 0) =>
  p._sendCommand({
    timestamp: Date.now(),
    p2pCommandType: InternalP2PCommandType.WithStringPayload,
    p2pCommand: {
      commandType: CommandType.CMD_SET_PAYLOAD,
      channel,
      value: JSON.stringify({ cmd: command, payload: {} }),
    },
    nestedCommandType: command,
  });

it("allows only the exact camera's read on an authenticated Guest catalog session", () => {
  const p = protocol();
  Object.assign(p, {
    guestCatalogConnection: { camera: "attached-camera", expires: Date.now() + 60_000 },
    sendQueue: [],
    sendQueuedMessage: jest.fn(),
    connected: true,
    gatewayNegotiations: 0,
  });
  const sendCatalog = (camera = "attached-camera", operation: CommandType = CommandType.CMD_DATABASE_QUERY_LOCAL, channel = 255) =>
    p.sendCommandWithStringPayload({
      commandType: CommandType.CMD_SET_PAYLOAD, channel,
      value: JSON.stringify({ account_id: "account", mChannel: channel, cmd: CommandType.CMD_DATABASE,
        payload: { cmd: operation, table: "history_record_info", payload: { device_info: [{ device_sn: camera }] } } }),
    });
  expect(() => sendCatalog()).toThrow("authenticated catalog read");
  p.encryption = EncryptionType.LEVEL_2;
  expect(() => sendCatalog("attached-camera", CommandType.CMD_DATABASE_QUERY_LOCAL, 0)).toThrow("authenticated catalog read");
  expect(() => sendCatalog("another-camera")).toThrow("account and camera scope");
  expect(() => sendCatalog("attached-camera", CommandType.CMD_DATABASE_DELETE)).toThrow("account and camera scope");
  expect(p.sendQueuedMessage).not.toHaveBeenCalled();
  sendCatalog();
  expect(p.sendQueuedMessage).toHaveBeenCalledTimes(1);
});

it("enforces the verified list and exact dates on a Guest date query", () => {
  const p = protocol();
  const dateScope = { cameras: ["attached-camera", "another-shared-camera"], startDate: "20261211", endDate: "20261212" };
  Object.assign(p, {
    guestCatalogConnection: { camera: "attached-camera", expires: Date.now() + 60_000, dateScope },
    sendQueue: [], sendQueuedMessage: jest.fn(), connected: true, gatewayNegotiations: 0,
    encryption: EncryptionType.LEVEL_2,
  });
  const sendQuery = (cameras: string[], overrides = {}) => p.sendCommandWithStringPayload({
    commandType: CommandType.CMD_SET_PAYLOAD, channel: 0,
    value: JSON.stringify({ account_id: "account", mChannel: 0, cmd: CommandType.CMD_DATABASE,
      payload: { cmd: CommandType.CMD_DATABASE_QUERY_BY_DATE, table: "history_record_info", payload: {
        device_info: cameras.map(device_sn => ({ device_sn })), start_date: dateScope.startDate,
        end_date: dateScope.endDate, start_time: "20261211000000",
        count: 100, storage_cloud: FilterStorageType.LOCAL, ...overrides,
      } } }),
  });
  expect(() => sendQuery([])).toThrow("account and camera scope");
  expect(() => sendQuery(["attached-camera", "unshared-camera"])).toThrow("account and camera scope");
  expect(() => sendQuery(dateScope.cameras, { end_date: "20261213" })).toThrow("account and camera scope");
  expect(p.sendQueuedMessage).not.toHaveBeenCalled();
  sendQuery(dateScope.cameras);
  expect(p.sendQueuedMessage).toHaveBeenCalledTimes(1);
});

it("permits only one exact saved-file request on the isolated Guest session", () => {
  const p = protocol();
  const path = "/zx/hdd_data9/Camera02/202612/20261215103211/20261215103211.zxvideo";
  Object.assign(p, {
    guestCatalogConnection: {
      camera: "attached-camera", expires: Date.now() + 60_000, savedRecording: { path, channel: 2 },
    },
    sendQueue: [], sendQueuedMessage: jest.fn(), connected: true, gatewayNegotiations: 0,
    encryption: EncryptionType.LEVEL_2,
  });
  const sendSaved = (overrides = {}) => p.sendCommandWithString({
    commandType: CommandType.CMD_DOWNLOAD_VIDEO, channel: 2, strValue: path, strValueSub: "account", ...overrides,
  });
  expect(() => sendSaved({ channel: 3 })).toThrow("exact authorized attempt");
  expect(() => sendSaved({ strValueSub: "owner" })).toThrow("exact authorized attempt");
  expect(() => sendSaved({ strValue: path.replace("hdd_data9", "emmcdata") })).toThrow("exact authorized attempt");
  expect(() => p.sendCommandWithoutData(CommandType.CMD_START_REALTIME_MEDIA, 2)).toThrow("exact authorized attempt");
  expect(() => p.sendCommandWithoutData(CommandType.CMD_DATABASE, 2)).toThrow("exact authorized attempt");
  expect(p.sendQueuedMessage).not.toHaveBeenCalled();
  sendSaved();
  expect(() => sendSaved()).toThrow("exact authorized attempt");
  expect(p.sendQueuedMessage).toHaveBeenCalledTimes(1);
});

describe("negotiated cipher-0 stored-image reads", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  it("sends database and image reads in clear using one increasing connection counter", async () => {
    const p = protocol();
    for (const cmd of [CommandType.CMD_DATABASE, CommandType.CMD_DATABASE_IMAGE]) await send(p, cmd);
    const packets = p.sendMessage.mock.calls.map((args: any[]) => args[3] as Buffer);
    expect(packets).toHaveLength(2);
    for (let i = 0; i < packets.length; i++) {
      // Command header precedes the ten-byte payload header.
      const body = packets[i].subarray(buildCommandHeader(0, CommandType.CMD_SET_PAYLOAD).length);
      expect(body.subarray(4, 8)).toEqual(Buffer.from([1, i + 1, 0, 0]));
      expect(JSON.parse(body.subarray(10).toString()).cmd).toBe(
        [CommandType.CMD_DATABASE, CommandType.CMD_DATABASE_IMAGE][i]
      );
    }
  });
  it.each(["unknown cipher", "nonzero cipher", "level2", "attached camera", "property write"])(
    "preserves encrypted framing for %s",
    async (kind) => {
      const p = protocol();
      if (kind === "unknown cipher") p.gatewayCipherId = undefined;
      if (kind === "nonzero cipher") p.gatewayCipherId = 1;
      if (kind === "level2") p.encryption = EncryptionType.LEVEL_2;
      await send(p, kind === "property write" ? 1234 : CommandType.CMD_DATABASE, kind === "attached camera" ? 2 : 0);
      expect(p.clearCommandCount).toBe(0);
      const packet = p.sendMessage.mock.calls[0][3] as Buffer;
      expect(() =>
        JSON.parse(packet.subarray(buildCommandHeader(0, CommandType.CMD_SET_PAYLOAD).length + 10).toString())
      ).toThrow();
    }
  );
  it("routes a clear DATA database body to normal normalization without confusing its ack", () => {
    const p = protocol();
    const handled = jest.spyOn(p, "handleDataControl");
    p.handleData({
      dataType: P2PDataType.DATA,
      commandId: CommandType.CMD_DATABASE,
      channel: 0,
      signCode: 0,
      type: 0,
      data: Buffer.from(JSON.stringify({ cmd: CommandType.CMD_DATABASE_QUERY_LATEST_INFO, mIntRet: 0, data: [] })),
    });
    expect(handled).toHaveBeenCalledTimes(1);
    expect(p.emit).toHaveBeenCalledWith("database query latest", 0, []);
  });
  it.each(["", "[]", null])(
    "completes empty local/date tables without throwing or waiting for more data (%p)",
    (value) => {
      const p = protocol();
      for (const [cmd, event] of [
        [CommandType.CMD_DATABASE_QUERY_LOCAL, "database query local"],
        [CommandType.CMD_DATABASE_QUERY_BY_DATE, "database query by date"],
      ] as const) {
        p.handleDataControl({
          commandId: CommandType.CMD_DATABASE,
          dataType: P2PDataType.CONTROL,
          channel: 0,
          signCode: 0,
          data: Buffer.from(JSON.stringify({ cmd, mIntRet: 0, data: value })),
        });
        expect(p.emit).toHaveBeenCalledWith(event, 0, []);
      }
    }
  );
});

it("routes an S380 station history response and distinguishes a real empty table from missing data", () => {
  const p = protocol();
  p.rawStation.station_sn = "T8030TEST";
  const receive = (data: unknown) => p.handleData({
    dataType: P2PDataType.DATA, commandId: CommandType.CMD_DATABASE,
    channel: 255, signCode: 0, type: 0,
    data: Buffer.from(JSON.stringify({
      cmd: CommandType.CMD_DATABASE_QUERY_COMBINATION_WITH_AI,
      table: "history_record_info", transaction: "synthetic", mIntRet: 0, data,
    })),
  });
  receive([{ table_name: "history_record_info", payload: [] }]);
  expect(p.emit).toHaveBeenCalledWith("database query local", 0, [], "synthetic", true);
  receive([]);
  expect(p.emit).toHaveBeenCalledWith("database query local", -1100, [], "synthetic", true);
});

it("delivers S380 saved history when crop timestamps are missing", () => {
  const p = protocol();
  p.rawStation.station_sn = "T8030TEST";
  p.handleData({
    dataType: P2PDataType.DATA, commandId: CommandType.CMD_DATABASE,
    channel: 255, signCode: 0, type: 0,
    data: Buffer.from(JSON.stringify({
      cmd: CommandType.CMD_DATABASE_QUERY_COMBINATION_WITH_AI,
      table: "history_record_info", transaction: "synthetic", mIntRet: 0,
      data: [
        { table_name: "history_record_info", payload: [{
          record_id: 42, device_sn: "SYNTHETIC", start_time: "2026-12-09 11:05:00",
          end_time: "2026-12-09 11:05:20",
        }] },
        { table_name: "record_crop_picture_info", payload: [{
          record_id: 42, picture_id: 7, crop_path: "/stored/crop.jpg",
        }] },
      ],
    })),
  });
  expect(p.emit).toHaveBeenCalledWith("database query local", 0, [
    expect.objectContaining({
      record_id: 42,
      history: expect.objectContaining({ start_time: expect.any(Date), end_time: expect.any(Date) }),
      picture: [expect.objectContaining({ picture_id: 7, event_time: null, start_time: null })],
    }),
  ], "synthetic", true);
});

it("converts the Guest date catalog's station-local timestamps using the requested offset", () => {
  const p = protocol();
  p.guestCatalogConnection = { dateScope: { stationOffset: "-05:00" } };
  p.handleDataControl({
    commandId: CommandType.CMD_DATABASE,
    dataType: P2PDataType.CONTROL,
    channel: 0,
    signCode: 0,
    data: Buffer.from(JSON.stringify({
      cmd: CommandType.CMD_DATABASE_QUERY_BY_DATE,
      mIntRet: 0, transaction: "fixture",
      data: [{ start_time: "2026-12-11 07:32:15", end_time: "2026-12-11 07:32:23" }],
    })),
  });
  expect(p.emit).toHaveBeenCalledWith("database query by date", 0, [expect.objectContaining({
    start_time: new Date("2026-12-11T12:32:15Z"),
    end_time: new Date("2026-12-11T12:32:23Z"),
  })], "fixture");
});
