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
