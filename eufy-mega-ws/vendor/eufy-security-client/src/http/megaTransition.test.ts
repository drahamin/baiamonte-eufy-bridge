import {
  checkGuestS380ParentDescriptor,
  checkGuestS380ParentName,
  summarizeGuestS380DescriptorFailure,
} from "./guestS380ParentIdentity";
import { DeviceType } from "./types";
import {
  extractNativeMegaDashboardCovers, guestSavedDownloadBlockers, guestStationDescriptorsNeeded, MegaTransition,
} from "./megaTransition";

describe("native Mega dashboard covers", () => {
  it("maps app covers to stable camera serials across field-name variants", () => {
    const covers = extractNativeMegaDashboardCovers([
      {
        device_sn: "camera-snake",
        local_cover_path: "https://example.invalid/snake.jpg",
        local_cover_time: 20,
      },
      {
        deviceSn: "camera-camel",
        coverUrl: "https://example.invalid/camel.jpg",
        coverTime: "30",
      },
    ]);

    expect(covers.get("camera-snake")).toEqual({
      path: "https://example.invalid/snake.jpg",
      time: 20,
    });
    expect(covers.get("camera-camel")).toEqual({
      path: "https://example.invalid/camel.jpg",
      time: 30,
    });
  });

  it("ignores devices without a stable serial or app cover", () => {
    const covers = extractNativeMegaDashboardCovers([
      { device_sn: "camera-no-cover" },
      { cover_path: "https://example.invalid/no-serial.jpg" },
    ]);

    expect(covers.size).toBe(0);
  });

  it("finds current-app covers nested in Mega parameter JSON", () => {
    const covers = extractNativeMegaDashboardCovers([{
      device_sn: "camera-a",
      params: [{
        param_type: 3100,
        param_value: JSON.stringify({
          snapshotUrl: "https://example.invalid/nested.jpg",
          snapshotTime: 400,
        }),
      }],
    }]);

    expect(covers.get("camera-a")).toEqual({
      path: "https://example.invalid/nested.jpg",
      time: 400,
    });
  });

  it("finds current-app covers nested in Base64 Mega parameters", () => {
    const payload = Buffer.from(JSON.stringify({
      localCoverPath: "/mnt/data/latest.jpg",
      localCoverTime: 500,
    })).toString("base64");
    const covers = extractNativeMegaDashboardCovers([
      { device_sn: "camera-a", params: [{ param_value: payload }] },
    ]);

    expect(covers.get("camera-a")).toEqual({
      path: "/mnt/data/latest.jpg",
      time: 500,
    });
  });
});

test("Guest discovery publishes a push cover only for the active profile and camera", async () => {
  const cover = { path: "https://fixture.invalid/guest.jpg", time: 1797240600 };
  const profile = { savedPushProbe: { binding: "guest-a" }, client: { hasValidSession: () => true } };
  const inventory = jest.fn().mockResolvedValue([{ device_sn: "camera-a", cover_path: "unverified", cover_time: 1 }]);
  const transition: MegaTransition = Object.assign(Object.create(MegaTransition.prototype), {
    guestProfile: { getClient: async () => profile },
    readSharedGuestCameras: inventory,
    guestPushProbe: { binding: "guest-a", camera: "camera-a", cover, abort: new AbortController() },
  });

  await expect(transition.getSharedGuestCameras()).resolves.toMatchObject([
    { device_sn: "camera-a", cover_path: cover.path, cover_time: cover.time },
  ]);
  inventory.mockResolvedValueOnce([{ device_sn: "camera-b" }]);
  await expect(transition.getSharedGuestCameras()).resolves.toMatchObject([
    { device_sn: "camera-b", cover_path: "", cover_time: 0 },
  ]);
  profile.savedPushProbe.binding = "guest-b";
  await expect(transition.getSharedGuestCameras()).resolves.toMatchObject([
    { device_sn: "camera-a", cover_path: "", cover_time: 0 },
  ]);
});

describe("Guest S380 parent identity", () => {
  const expected = "Example HomeBase";

  it("matches a name returned for the exact parent in a Home visible to the Guest", () => {
    expect(checkGuestS380ParentName([
      { name: " example homebase ", perHome: true },
      { name: "", perHome: false },
    ], expected)).toBe("matched");
  });

  it("requires a named per-Home parent row", () => {
    expect(checkGuestS380ParentName([], expected)).toBe("unverified");
    expect(checkGuestS380ParentName([
      { name: expected, perHome: false },
    ], expected)).toBe("unverified");
  });

  it("distinguishes a different parent name and inconsistent inventory", () => {
    expect(checkGuestS380ParentName([
      { name: "Another HomeBase", perHome: true },
    ], expected)).toBe("mismatched");
    expect(checkGuestS380ParentName([
      { name: expected, perHome: true },
      { name: "Another HomeBase", perHome: false },
    ], expected)).toBe("conflicting");
  });
});

describe("Guest S380 Home descriptor", () => {
  const parent = { device_sn: "PARENT1234", house_id: "home-a", device_type: DeviceType.HB3, device_name: "Example HomeBase" };
  const inspect = (rows: unknown[]) =>
    checkGuestS380ParentDescriptor(rows, parent.device_sn, parent.house_id, parent.device_name);

  it("accepts the expected name on the exact parent", () => {
    expect(inspect([parent])).toBe("matched");
  });

  it("ignores unrelated serials and accepts partial metadata for the verified parent", () => {
    expect(inspect([{ ...parent, device_sn: "ANOTHER123" }])).toBe("unverified");
    expect(inspect([{ ...parent, device_type: undefined }])).toBe("matched");
  });

  it("accepts one Home from an account-level result and rejects contradictory Homes", () => {
    const inspectAccount = (rows: unknown[]) =>
      checkGuestS380ParentDescriptor(rows, parent.device_sn, "", parent.device_name);
    expect(inspectAccount([parent])).toBe("matched");
    expect(inspectAccount([parent, { ...parent, house_id: "home-b" }])).toBe("conflicting");
  });

  it("rejects conflicting Home IDs, models and names", () => {
    expect(inspect([{ ...parent, house_id: "home-b" }])).toBe("conflicting");
    expect(inspect([{ ...parent, device_type: -1 }])).toBe("conflicting");
    expect(inspect([parent, { ...parent, device_name: "Other HomeBase" }])).toBe("conflicting");
  });

  it("rejects an oversize descriptor response", () => {
    expect(inspect(Array.from({ length: 2049 }, () => parent))).toBe("unverified");
  });
});

describe("Guest S380 descriptor failure diagnostics", () => {
  const classify = summarizeGuestS380DescriptorFailure;

  it("keeps the status and vendor code without retaining response text or headers", () => {
    expect(classify({
      vendorCode: 10017, httpStatus: 200, requestStage: "endpoint",
      headers: { authorization: "private" }, message: "private",
    }, true)).toEqual({ reason: "vendor_response", vendorCode: 10017, httpStatus: 200, requestStage: "endpoint" });
    expect(classify({ httpStatus: 401, requestStage: "key_exchange", message: "private" }, true))
      .toEqual({ reason: "http_response", httpStatus: 401, requestStage: "key_exchange" });
  });

  it("reports an expired session with safe status metadata", () => {
    expect(classify({ httpStatus: 401 }, false)).toEqual({ reason: "session_invalid", httpStatus: 401 });
    expect(classify(undefined, false)).toEqual({ reason: "session_invalid" });
  });

  it("distinguishes a timed-out request, network error, and malformed response", () => {
    expect(classify({ name: "TimeoutError", url: "private" }, true)).toEqual({ reason: "transport_timeout" });
    expect(classify({ code: "ENOTFOUND" }, true)).toEqual({ reason: "transport_error" });
    expect(classify(new SyntaxError("private"), true)).toEqual({ reason: "invalid_response" });
  });

  it("discards unknown code strings and out-of-range numeric metadata", () => {
    expect(classify({ vendorCode: 1000000, httpStatus: 604, code: "private" }, true)).toEqual({ reason: "unknown" });
  });
});

describe("Guest saved download station scope", () => {
  it("reads station membership for the continuous archive as well as the one-shot download and catalog", () => {
    expect(guestStationDescriptorsNeeded(undefined, { archiveSavedMedia: true })).toBe(true);
    expect(guestStationDescriptorsNeeded(undefined, { claimSavedDownload: async () => true })).toBe(true);
    expect(guestStationDescriptorsNeeded({ targetMinute: 0 }, undefined)).toBe(true);
    expect(guestStationDescriptorsNeeded(undefined, {})).toBe(false);
    expect(guestStationDescriptorsNeeded(undefined, undefined)).toBe(false);
  });

  const ready = {
    downloadMode: true, inventoryTruncated: false, routeSelected: true, stationMembers: 1, guestMembers: 1,
    conflictingMembers: false, conflictingRoutes: false, selectors: 1, categories: 1,
  };

  it("reports no blockers for a complete scope", () => {
    expect(guestSavedDownloadBlockers(ready)).toEqual([]);
  });

  it("names each failed gate with a fixed reason", () => {
    expect(guestSavedDownloadBlockers({ ...ready, stationMembers: 0, guestMembers: 0, selectors: 0 }))
      .toEqual(["station_membership_not_read", "cipher_selector_missing"]);
    expect(guestSavedDownloadBlockers({ ...ready, guestMembers: 0, conflictingMembers: true, selectors: 0 }))
      .toEqual(["guest_member_missing", "conflicting_members", "cipher_selector_missing"]);
    expect(guestSavedDownloadBlockers({
      ...ready, downloadMode: false, inventoryTruncated: true, routeSelected: false,
      conflictingRoutes: true, selectors: 2, categories: 2,
    })).toEqual([
      "download_mode_unavailable", "inventory_truncated", "station_route_missing",
      "conflicting_routes", "multiple_cipher_selectors", "multiple_categories",
    ]);
  });
});
