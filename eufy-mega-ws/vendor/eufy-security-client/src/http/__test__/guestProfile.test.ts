import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GuestDiscoveryProfile, guestOptions, parseGuestCatalogMinute } from "../guestProfile";
import { MegaHTTPApi } from "../megaApi";
import { ResponseErrorCode } from "../types";

const settings = {
  guest_profile_enabled: true,
  guest_username: " Reader@EXAMPLE.test ",
  guest_password: "synthetic",
  guest_country: "us",
  guest_camera_name: " Shared Fixture ",
};

describe("separate read-only Guest profile", () => {
  afterEach(() => jest.restoreAllMocks());

  it("requires opt-in, one named camera, and a separate username", () => {
    expect(guestOptions(settings, "operator@example.test")).toEqual({
      username: "reader@example.test", password: "synthetic", country: "US", camera: "shared fixture",
    });
    expect(guestOptions(settings, " READER@example.test ")).toBeUndefined();
    expect(guestOptions({ ...settings, guest_profile_enabled: false }, "")).toBeUndefined();
    expect(guestOptions({ ...settings, guest_camera_name: "" }, "")).toBeUndefined();
    expect(guestOptions({ ...settings, guest_verification_code: "123" }, "")).toBeUndefined();
  });

  it("preserves a separate verification challenge without sending a second email", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eufy-guest-fixture-"));
    try {
      const file = path.join(dir, "options.json");
      await fs.writeFile(file, JSON.stringify(settings));
      jest.spyOn(MegaHTTPApi.prototype, "init").mockResolvedValue(undefined);
      jest.spyOn(MegaHTTPApi.prototype, "estimateDomain").mockResolvedValue({});
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockResolvedValue(undefined as never);
      jest.spyOn(MegaHTTPApi.prototype, "clusterHost").mockReturnValue("fixture.example.test");
      jest.spyOn(MegaHTTPApi.prototype, "hasValidSession").mockReturnValue(true);
      const send = jest.spyOn(MegaHTTPApi.prototype, "sendVerifyCode").mockResolvedValue({ code: 0 });
      const login = jest.spyOn(MegaHTTPApi.prototype, "login")
        .mockResolvedValueOnce({ code: ResponseErrorCode.CODE_NEED_VERIFY_CODE })
        .mockResolvedValueOnce({ code: 0 });
      const profile = new GuestDiscoveryProfile(file, dir, "primary@example.test");
      expect(await profile.getClient()).toBeUndefined();
      expect(await profile.getClient()).toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      expect(login).toHaveBeenCalledTimes(1);
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_verification_code: "654321" }));
      expect((await profile.getClient())?.camera).toBe("shared fixture");
      expect(login).toHaveBeenLastCalledWith("reader@example.test", "synthetic", "654321");
      expect(await profile.getClient()).toBeDefined();
      expect(login).toHaveBeenCalledTimes(2);
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_s380_date_catalog_minute: "2026-12-11T07:32-05:00" }));
      expect((await profile.getClient())?.catalogMinute).toEqual({
        startDate: "20261211", endDate: "20261212", targetMinute: Date.parse("2026-12-11T12:32:00Z"), stationOffset: "-05:00",
      });
      expect(login).toHaveBeenCalledTimes(2);
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_classic_video_probe: true }));
      expect((await profile.getClient())?.classicVideoProbe).toBe(true);
      expect(login).toHaveBeenCalledTimes(2);
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_regional_history_probe: true }));
      expect((await profile.getClient())?.regionalHistoryProbe).toBe(true);
      expect(login).toHaveBeenCalledTimes(2);
      const archive = { ...settings, guest_s380_saved_media_archive: true, guest_saved_push_probe: true };
      await fs.writeFile(file, JSON.stringify(archive));
      await expect(profile.getClient()).resolves.toBeUndefined();
      await fs.writeFile(file, JSON.stringify({ ...archive, guest_saved_push_continuous: true }));
      expect((await profile.getClient())?.savedPushProbe).toMatchObject({ archiveSavedMedia: true, continuous: true });
      await fs.writeFile(file, JSON.stringify({ ...archive, guest_saved_push_continuous: true, guest_saved_download_account: "selector" }));
      expect((await profile.getClient())?.savedPushProbe).toMatchObject({ archiveSavedMedia: true, savedDownloadAccount: "selector" });
      await fs.writeFile(file, JSON.stringify({ ...archive, guest_saved_push_continuous: true, guest_saved_download_account: "member" }));
      expect((await profile.getClient())?.savedPushProbe).not.toHaveProperty("savedDownloadAccount");
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_saved_push_probe: true, guest_saved_download_account: "selector" }));
      expect((await profile.getClient())?.savedPushProbe).not.toHaveProperty("savedDownloadAccount");
      await fs.writeFile(file, JSON.stringify({ ...archive, guest_saved_push_continuous: true, guest_regional_history_probe: true }));
      await expect(profile.getClient()).resolves.toBeUndefined();
      expect(login).toHaveBeenCalledTimes(2);
      await fs.writeFile(file, JSON.stringify({ ...settings, guest_regional_history_probe: true }));
      const saved = await fs.readFile(path.join(dir, "guest-discovery-session.json"), "utf8");
      expect(saved).not.toContain("synthetic");
      expect(saved).not.toContain("654321");
      await fs.rm(path.join(dir, "guest-discovery-session.json"));
      await expect(profile.getClient()).resolves.toBeUndefined();
      expect(login).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});


it.each(["2026-02-30T07:32-05:00", "2026-12-11T24:00Z", "2026-12-11T07:32", "2026-12-11T07:32:18Z"])(
  "rejects an invalid or zone-free catalog minute (%s)", minute => {
    expect(parseGuestCatalogMinute(minute)).toBeUndefined();
  }
);
