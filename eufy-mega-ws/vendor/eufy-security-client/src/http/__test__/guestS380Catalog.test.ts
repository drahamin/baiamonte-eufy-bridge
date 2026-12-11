import { EventEmitter } from "node:events";
import { P2PClientProtocol } from "../../p2p/session";
import { CommandType } from "../../p2p/types";
import { probeGuestS380Catalog } from "../guestS380Catalog";
import { MegaHTTPApi } from "../megaApi";

jest.mock("../../p2p/session");

const target = {
  stationSerial: "T8030FIXTURE001", cameraSerial: "T8160FIXTURE001", channel: 2,
  p2pDid: "fixture-p2p-id", cloudRoute: "fixture-route", memberUserId: "guest-fixture", memberType: 0,
};
const key = { key: "fixture-connection-key", expires: Date.now() + 120_000 };
const record = {
  station_sn: target.stationSerial, device_sn: target.cameraSerial,
  history: { write_status: 1, frame_num: 120, storage_path: "/zx/emmcdata/Camera02/202612/20261210155900/20261210155900.zxvideo" },
};
const client = () => ({
  getGuestStationConnectionKey: jest.fn<Promise<typeof key | undefined>, [string, string?]>().mockResolvedValue(key),
  isAuthenticatedMember: jest.fn((user: unknown) => user === target.memberUserId),
});

beforeEach(() => jest.clearAllMocks());

it("asks only for the exact station key and stops on a missing key or unverified station membership", async () => {
  const mega = client();
  mega.getGuestStationConnectionKey.mockResolvedValueOnce(undefined);
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, target)).toEqual({ key: "not_issued" });
  expect(await probeGuestS380Catalog(mega as unknown as MegaHTTPApi, { ...target, memberType: undefined })).toEqual({
    key: "issued", catalog: "station_membership_unverified",
  });
  expect(mega.getGuestStationConnectionKey.mock.calls).toEqual([
    [target.stationSerial, undefined], [target.stationSerial, undefined],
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
  const [{ commandType, value }] = session.sendCommandWithStringPayload.mock.calls[0];
  expect(commandType).toBe(CommandType.CMD_SET_PAYLOAD);
  expect(JSON.parse(value)).toMatchObject({
    account_id: target.memberUserId,
    cmd: CommandType.CMD_DATABASE,
    payload: { cmd: CommandType.CMD_DATABASE_QUERY_LOCAL, table: "history_record_info",
      payload: { device_info: [{ device_sn: target.cameraSerial }], storage_cloud: 1 } },
  });
  expect(session.listenerCount("database query local")).toBe(0);
  expect(session.dispose).toHaveBeenCalledTimes(1);
});
