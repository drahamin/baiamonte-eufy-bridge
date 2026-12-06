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
