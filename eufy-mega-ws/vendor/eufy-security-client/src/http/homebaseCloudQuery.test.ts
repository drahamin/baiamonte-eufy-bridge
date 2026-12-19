import { summarizeGuestCameraInventory, summarizeHomeBaseCloudFailure, summarizeHomeBaseCloudInventory } from "./homebaseCloudQuery";

describe("scoped cloud HomeBase query results", () => {
  const hub = { station_sn: "TARGET1234", station_name: "Test Base", member: { account: "private" } };

  it("reports only exact station presence and a name comparison without returning raw records", () => {
    expect(summarizeHomeBaseCloudInventory(
      [hub, { ...hub, station_sn: "OTHER123" }, { ...hub, device_sn: "CAMERA123" }],
      { profile: "guest", query: "hub_inventory", expectedName: "test base" }, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: true, matchingRows: 1, nameMatch: "matched" });
  });

  it("adds only valid cloud-reported metadata for one exact hub", () => {
    const documented = {
      ...hub, station_model: "T8030", main_sw_version: "3.8.9.4", main_hw_version: "1.0.0",
      p2p_did: "private-route", params: [{ param_value: "private" }],
    };
    const query = { profile: "guest", query: "hub_inventory", expectedName: "Test Base" } as const;
    expect(summarizeHomeBaseCloudInventory(
      [documented, { ...documented, station_sn: "OTHER123", main_sw_version: "8.0.0" }], query, hub.station_sn,
    )).toEqual({
      status: "ok", stationPresent: true, matchingRows: 1, nameMatch: "matched",
      cloudReportedHub: { model: "T8030", firmware: "3.8.9.4", hardware: "1.0.0" },
    });
    expect(summarizeHomeBaseCloudInventory(
      [documented, { ...documented, main_sw_version: "8.0.0" }], query, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: true, matchingRows: 2, nameMatch: "matched" });
    expect(summarizeHomeBaseCloudInventory(
      [{ ...documented, station_model: "unknown", main_sw_version: "private", main_hw_version: "https://example.org" }],
      query, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: true, matchingRows: 1, nameMatch: "matched" });
  });

  it("does not treat a child's reported parent as an inventory match for the descriptor", () => {
    expect(summarizeHomeBaseCloudInventory(
      [hub, { ...hub, device_sn: "CAMERA123", device_name: "Test Base" }],
      { profile: "guest", query: "device_descriptor", expectedName: "Test Base" }, hub.station_sn,
    )).toEqual({ status: "ok", stationPresent: false, matchingRows: 0, nameMatch: "absent" });
  });

  it("checks only the exact Guest camera, its parent and its channel", () => {
    const exact = { device_sn: "CAMERA123", station_sn: hub.station_sn, device_channel: 3, member: "private" };
    expect(summarizeGuestCameraInventory(
      [{ ...exact, device_sn: "ANOTHER" }, exact], "CAMERA123", hub.station_sn, 3,
    )).toEqual({ status: "ok", cameraPresent: true, matchingRows: 1, parent: "matched", channel: "matched" });
    expect(summarizeGuestCameraInventory(
      [exact, { ...exact, device_channel: 8 }], "CAMERA123", hub.station_sn, 3,
    )).toEqual({ status: "ok", cameraPresent: true, matchingRows: 2, parent: "matched", channel: "unverified" });
    expect(summarizeGuestCameraInventory(
      [exact, { ...exact, station_sn: "ANOTHER" }], "CAMERA123", hub.station_sn, 3,
    )).toEqual({ status: "ok", cameraPresent: true, matchingRows: 2, parent: "unverified", channel: "unverified" });
    expect(summarizeGuestCameraInventory(
      [{ ...exact, device_sn: "ANOTHER" }], "CAMERA123", hub.station_sn, 3,
    )).toEqual({ status: "ok", cameraPresent: false, matchingRows: 0, parent: "unverified", channel: "unverified" });
  });

  it("distinguishes missing inventory and vendor rejection from a true empty result", () => {
    expect(summarizeHomeBaseCloudInventory(undefined, { profile: "guest", query: "hub_inventory" }, hub.station_sn))
      .toEqual({ status: "unavailable", reason: "descriptor_array_missing" });
    expect(summarizeHomeBaseCloudFailure({ vendorCode: 10000, httpStatus: 200, message: "private" }, true))
      .toEqual({ status: "unavailable", reason: "vendor_response", vendorCode: 10000, httpStatus: 200 });
  });
});
