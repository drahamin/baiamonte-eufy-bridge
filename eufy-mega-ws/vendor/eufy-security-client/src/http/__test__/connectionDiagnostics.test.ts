import { Station } from "../station";
import { controlWriteSupported } from "../controlSupport";

it.each(["peer-closed", "timed-out", "local", "idle-sleep", "socket-closed"])("retains the observed %s close reason without reconnecting a camera-only session", (reason) => {
  const station = Object.create(Station.prototype) as any;
  station.databaseReadWatchdog = { reset: jest.fn() };
  station.getSerial = () => "SYNTHETIC";
  station.emit = jest.fn();
  station.mediaOnly = true;
  station.scheduleReconnect = jest.fn();
  station.onDisconnect(reason);
  expect(station.emit).toHaveBeenCalledWith("close", station, reason);
  const diagnostic = station.getConnectionDiagnostics();
  expect(diagnostic.reason).toBe(reason);
  expect(Number.isFinite(Date.parse(diagnostic.updatedAt))).toBe(true);
  diagnostic.reason = "tampered";
  expect(station.getConnectionDiagnostics().reason).toBe(reason);
  expect(station.scheduleReconnect).not.toHaveBeenCalled();
});

it("guards only the app-audited broken S120 writes", () => {
  expect(controlWriteSupported("T81A0", "speakerVolume")).toBe(false);
  expect(controlWriteSupported("T81A0", "lightSettingsBrightnessManual")).toBe(false);
  expect(controlWriteSupported("T81A0", "light")).toBe(true);
  expect(controlWriteSupported("T8410", "speakerVolume")).toBe(true);
  expect(controlWriteSupported("T8214", "speakerVolume")).toBe(true);
});


it("addresses the S380 storage read on the station channel, without format or erase commands", () => {
  const station = Object.create(Station.prototype) as any;
  station.rawStation = { station_sn: "SYNTHETIC", device_type: 18, member: { admin_user_id: "synthetic-account" } };
  station.isStation = () => true;
  station.p2pSession = { sendCommandWithStringPayload: jest.fn() };
  station.getStorageInfoEx();
  const request = station.p2pSession.sendCommandWithStringPayload.mock.calls[0][0];
  expect(request.commandType).toBe(1350);
  expect(request.channel).toBe(255);
  expect(JSON.parse(request.value)).toEqual({ account_id: "synthetic-account", cmd: 1307, mChannel: 255, mValue3: 0, payload: { version: 0, cmd: 11001 } });
});

it("uses an S380 station history page for saved events, leaving explicit filters on the legacy route", () => {
  const station = Object.create(Station.prototype) as any;
  station.rawStation = { station_sn: "SYNTHETIC", device_type: 18, member: { admin_user_id: "synthetic-account" } };
  station.getModel = () => "T8030";
  station.hasCommand = () => true;
  station.p2pSession = { sendCommandWithStringPayload: jest.fn() };
  const start = new Date(2026, 11, 8);
  const end = new Date(2026, 11, 9);
  station.databaseQueryLocal(["SYNTHETIC_CHILD"], start, end);
  const request = station.p2pSession.sendCommandWithStringPayload.mock.calls[0][0];
  expect(request.commandType).toBe(1350);
  expect(request.channel).toBe(255);
  expect(JSON.parse(request.value)).toEqual({
    account_id: "synthetic-account", cmd: 1306, mChannel: 255, mValue3: 0,
    payload: {
      table: "history_record_info", cmd: 10017, transaction: expect.stringMatching(/^\d+$/),
      payload: {
        count: 20, start_date: "20261208", end_date: "20261209", start_time: "0",
        event_type: 0, ai_type: 0, storage_cloud: -1, trigger_type: 0, detection_type: 0, flag: 0,
      },
    },
  });
  expect(() => station.databaseQueryLocal(["SYNTHETIC_CHILD"], start, end, 1)).toThrow("busy");
  clearTimeout(station.s380HistoryRead.timer);
  station.s380HistoryRead = undefined;
  station.databaseQueryLocal(["SYNTHETIC_CHILD"], start, end, 1);
  const legacy = station.p2pSession.sendCommandWithStringPayload.mock.calls[1][0];
  expect(legacy.channel).toBe(0);
  expect(JSON.parse(legacy.value).payload.payload).toMatchObject({
    start_time: "20261208000000", device_info: [{ device_sn: "SYNTHETIC_CHILD" }], event_type: 1,
  });
});

it("tries the alternate S380 hub table once and emits unavailable when both reads are silent", () => {
  jest.useFakeTimers();
  const station = Object.create(Station.prototype) as any;
  station.rawStation = { station_sn: "T8030SYNTHETIC", device_type: 18, member: { admin_user_id: "synthetic-account" } };
  station.getModel = () => "T8030";
  station.hasCommand = () => true;
  station.isConnected = () => true;
  station.emit = jest.fn();
  station.p2pSession = { sendCommandWithStringPayload: jest.fn() };
  try {
    const start = new Date(2026, 11, 8);
    const end = new Date(2026, 11, 9);
    station.databaseQueryLocal(["SYNTHETIC_CHILD"], start, end);
    expect(station.p2pSession.sendCommandWithStringPayload).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10_000);
    const [request] = station.p2pSession.sendCommandWithStringPayload.mock.calls[1];
    expect(request.channel).toBe(255);
    const alternate = JSON.parse(request.value);
    expect(alternate.payload).toMatchObject({
      cmd: 10011, table: "history_record_info",
      payload: { start_date: "20261208", end_date: "20261209", start_time: "0", res_unzip: 1 },
    });
    expect(alternate.payload.transaction).not.toBe(JSON.parse(station.p2pSession.sendCommandWithStringPayload.mock.calls[0][0].value).payload.transaction);
    jest.advanceTimersByTime(16_000);
    expect(station.p2pSession.sendCommandWithStringPayload).toHaveBeenCalledTimes(2);
    expect(station.emit).toHaveBeenCalledWith("database query local", station, -1100, []);
  } finally {
    jest.useRealTimers();
  }
});

it.each([false, true])("paginates an explicit S380 day and never returns a stalled partial day (stalled=%s)", (stalled) => {
  jest.useFakeTimers();
  const station = Object.create(Station.prototype) as any;
  station.rawStation = { station_sn: "T8030TEST", device_type: 18, member: { admin_user_id: "synthetic-account" } };
  station.getModel = () => "T8030";
  station.hasCommand = () => true;
  station.isConnected = () => true;
  station.onDatabaseQueryLocal = jest.fn();
  station.api = { getPersistentData: () => ({ user_id: "synthetic-account" }) };
  station.p2pSession = { sendCommandWithStringPayload: jest.fn() };
  const day = new Date(2026, 11, 29);
  const row = (id: number, date = day) => ({ record_id: id, history: { start_time: date } });
  const sent = () => JSON.parse(station.p2pSession.sendCommandWithStringPayload.mock.lastCall[0].value).payload;
  try {
    station.api.getPersistentData = () => ({ user_id: "different-account" });
    expect(() => station.databaseQueryLocal(["SYNTHETIC_CHILD"], day, day, 0, 0, 0, true)).toThrow("signed-in HomeBase owner");
    expect(station.p2pSession.sendCommandWithStringPayload).not.toHaveBeenCalled();
    station.api.getPersistentData = () => ({ user_id: "synthetic-account" });
    station.databaseQueryLocal(["SYNTHETIC_CHILD"], day, day, 0, 0, 0, true);
    const primary = sent();
    station.onLocalHistoryReply(0, Array.from({ length: 20 }, (_, i) => row(82 - i)), primary.transaction, false);
    const first = sent();
    expect(first).toMatchObject({
      cmd: 10011,
      payload: { count: 50, start_date: "20261229", end_date: "20261230", start_id: 0 },
    });
    const rows = Array.from({ length: 50 }, (_, i) => row(82 - i));
    station.onLocalHistoryReply(0, rows, first.transaction, true);
    const second = sent();
    expect(second.payload.start_id).toBe(33);
    expect(second.transaction).not.toBe(first.transaction);
    station.onLocalHistoryReply(0, rows, first.transaction, true); // Late reply to the previous page.
    expect(station.onDatabaseQueryLocal).not.toHaveBeenCalled();
    station.onLocalHistoryReply(0, stalled ? rows : [row(33), row(32), row(31, new Date(2026, 11, 28))], second.transaction, true);
    expect(station.onDatabaseQueryLocal).toHaveBeenCalledTimes(1);
    expect(station.onDatabaseQueryLocal).toHaveBeenCalledWith(
      stalled ? -1100 : 0,
      stalled ? [] : [...rows, row(32)],
    );
  } finally {
    jest.useRealTimers();
  }
});
