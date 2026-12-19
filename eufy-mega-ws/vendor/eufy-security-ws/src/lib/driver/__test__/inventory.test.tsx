import { jest, it, expect } from "@jest/globals";
import { DriverMessageHandler } from "../message_handler.js";
import { DriverCommand } from "../command.js";

it("reads cached discovery without refreshing cloud or opening camera sessions", async () => {
  const driver = {
    getDevices: jest.fn(async () => [{ getSerial: () => "CAMERA" }]),
    getStations: jest.fn(async () => [{ getSerial: () => "STATION", getConnectionDiagnostics: () => ({ reason: "idle-sleep", updatedAt: "2026-12-06T12:00:00Z" }) }]),
    isConnected: () => true,
    refreshCloudData: jest.fn(),
    startStationLivestream: jest.fn(),
  };
  const result = await DriverMessageHandler.handle(
    { command: DriverCommand.getInventory, messageId: "test" }, driver as any, {} as any, {} as any, {} as any,
  );
  expect(result).toEqual({ connected: true, devices: ["CAMERA"], stations: ["STATION"], connections: { STATION: { reason: "idle-sleep", updatedAt: "2026-12-06T12:00:00Z" } } });
  expect(driver.refreshCloudData).not.toHaveBeenCalled();
  expect(driver.startStationLivestream).not.toHaveBeenCalled();
});

it("routes the schema-21 cloud inventory query without opening a device session", async () => {
  const request = { profile: "guest" as const, query: "hub_inventory" as const };
  const response = { status: "ok", stationPresent: false, matchingRows: 0, nameMatch: "absent" };
  const driver = {
    queryHomeBaseCloud: jest.fn(async () => response),
    startStationLivestream: jest.fn(),
    connect: jest.fn(),
  };

  const result = await DriverMessageHandler.handle(
    { command: DriverCommand.queryHomeBaseCloud, messageId: "guest-test", request },
    driver as any, { schemaVersion: 21 } as any, {} as any, {} as any,
  );

  expect(result).toEqual(response);
  expect(driver.queryHomeBaseCloud).toHaveBeenCalledTimes(1);
  expect(driver.queryHomeBaseCloud).toHaveBeenCalledWith(request);
  expect(driver.connect).not.toHaveBeenCalled();
  expect(driver.startStationLivestream).not.toHaveBeenCalled();
});
