import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GuestDiscoveryProfile, guestOptions } from "../guestProfile";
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
      const saved = await fs.readFile(path.join(dir, "guest-discovery-session.json"), "utf8");
      expect(saved).not.toContain("synthetic");
      expect(saved).not.toContain("654321");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
