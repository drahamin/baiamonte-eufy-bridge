import { checkGuestS380ParentName } from "./guestS380ParentIdentity";
import { extractNativeMegaDashboardCovers, MegaTransition } from "./megaTransition";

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
