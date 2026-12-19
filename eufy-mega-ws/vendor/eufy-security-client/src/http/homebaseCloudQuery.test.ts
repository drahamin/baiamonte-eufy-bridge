import { summarizeHomeBaseCloudFailure, summarizeHomeBaseCloudInventory } from "./homebaseCloudQuery";

describe("scoped cloud HomeBase query results", () => {
  const hub = { station_sn: "TARGET1234", station_name: "Test Base", member: { account: "private" } };

  it("reports only exact station presence and a name comparison without returning raw records", () => {
    expect(summarizeHomeBaseCloudInventory(
      [hub, { ...hub, station_sn: "OTHER123" }, { ...hub, device_sn: "CAMERA123" }],
      { profile: "guest", query: "hub_inventory", expectedName: "test base" }, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: true, matchingRows: 1, nameMatch: "matched" });
  });

  it("does not treat a child's reported parent as an inventory match for the descriptor", () => {
    expect(summarizeHomeBaseCloudInventory(
      [hub, { ...hub, device_sn: "CAMERA123", device_name: "Test Base" }],
      { profile: "guest", query: "device_descriptor", expectedName: "Test Base" }, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: false, matchingRows: 0, nameMatch: "absent" });
  });

  it("distinguishes missing inventory and vendor rejection from a true empty result", () => {
    expect(summarizeHomeBaseCloudInventory(undefined, { profile: "guest", query: "hub_inventory" }, hub.station_sn))
      .toEqual({ status: "unavailable", reason: "descriptor_array_missing" });
    expect(summarizeHomeBaseCloudFailure({ vendorCode: 10000, httpStatus: 200, message: "private" }, true))
      .toEqual({ status: "unavailable", reason: "vendor_response", vendorCode: 10000, httpStatus: 200 });
  });
});
