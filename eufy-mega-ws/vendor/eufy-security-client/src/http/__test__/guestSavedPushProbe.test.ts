import { EventEmitter } from "node:events";
import { PushNotificationService } from "../../push/service";
import type { PushMessage } from "../../push/models";
import { guestSavedPushFields, observeGuestSavedPush } from "../guestSavedPushProbe";
import type { MegaHTTPApi } from "../megaApi";
import { StorageType } from "../types";

jest.mock("../../push/service", () => ({
  PushNotificationService: { initialize: jest.fn() },
}));

const scope = { station: "fixture-station", camera: "fixture-camera", channel: 2 };
const cover = "https://vendor.example.test/fixture";
const acceptsCover = (url: string) => url === cover;
const message = (eventTime: number): PushMessage => ({
  station_sn: scope.station,
  device_sn: scope.camera,
  channel: scope.channel,
  event_time: eventTime,
  storage_type: StorageType.LOCAL,
  file_path: "/zx/hdd_data0/Camera02/202612/20261210120000/20261210120000.zxvideo",
  pic_url: cover,
});

function fixture() {
  const push = Object.assign(new EventEmitter(), {
    open: jest.fn().mockResolvedValue({}),
    close: jest.fn(),
  });
  jest.mocked(PushNotificationService.initialize).mockResolvedValue(push as unknown as PushNotificationService);
  const registerPushToken = jest.fn().mockResolvedValue({ code: 0 });
  const mega = { hasValidSession: () => true, registerPushToken } as unknown as MegaHTTPApi;
  return { push, registerPushToken, mega };
}

test("accepts only a fresh, exact Guest camera, hub, channel, and local recording", () => {
  const now = Date.now();
  const exact = message(now);
  expect(guestSavedPushFields(exact, scope, now, acceptsCover)).toEqual({
    clipPathReported: true, thumbnailReported: true,
  });
  for (const update of [
    { station_sn: "different" }, { device_sn: "different" }, { channel: 3 },
    { event_time: now - 16 * 60_000 }, { storage_type: StorageType.CLOUD },
  ]) {
    expect(guestSavedPushFields({ ...exact, ...update }, scope, now, acceptsCover)).toBeUndefined();
  }
  expect(guestSavedPushFields({
    ...exact, file_path: "20261210120000", pic_url: "https://example.test/other",
  }, scope, now, acceptsCover)).toEqual({ clipPathReported: false, thumbnailReported: false });
});

test("registers once on the isolated Guest client and returns only field presence", async () => {
  const { push, mega, registerPushToken } = fixture();
  const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal);
  await Promise.resolve();
  push.emit("credential", {});
  push.emit("connect", "fixture-push-token");
  push.emit("connect", "other-token");
  await Promise.resolve();
  push.emit("message", message(Date.now()));
  await expect(result).resolves.toEqual({
    status: "matched_event", clipPathReported: true, thumbnailReported: true,
    pushSetupReady: true, pushSocketReady: true, registrationRequested: true,
  });
  expect(PushNotificationService.initialize).toHaveBeenLastCalledWith(true);
  expect(registerPushToken.mock.calls).toEqual([["fixture-push-token"]]);
  expect(push.close).toHaveBeenCalled();
});

test("cancels a pending startup without sending a later registration", async () => {
  const { push, mega, registerPushToken } = fixture();
  let completeOpen: (value: object) => void = () => undefined;
  push.open.mockReturnValueOnce(new Promise(resolve => { completeOpen = resolve; }));
  const controller = new AbortController();
  const result = observeGuestSavedPush(mega, scope, acceptsCover, controller.signal);
  await Promise.resolve();
  controller.abort();
  push.emit("connect", "late-token");
  completeOpen({});
  await expect(result).resolves.toMatchObject({ status: "cancelled" });
  expect(registerPushToken).not.toHaveBeenCalled();
  expect(push.close).toHaveBeenCalled();
});

test("distinguishes metadata split across notifications from a complete event", async () => {
  jest.useFakeTimers();
  try {
    const { push, mega } = fixture();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal);
    await Promise.resolve();
    push.emit("credential", {});
    push.emit("connect", "fixture-push-token");
    await Promise.resolve();
    const exact = message(Date.now());
    push.emit("message", { ...exact, pic_url: undefined });
    push.emit("message", { ...exact, file_path: undefined });
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await expect(result).resolves.toEqual({
      status: "observation_window_ended", clipPathReported: true, thumbnailReported: true,
      pushSetupReady: true, pushSocketReady: true, registrationRequested: true,
    });
  } finally {
    jest.useRealTimers();
  }
});


test.each([false, true])("registration timeout reports whether the push socket opened (%s)", async socketOpened => {
  jest.useFakeTimers();
  try {
    const { push, mega, registerPushToken } = fixture();
    registerPushToken.mockReturnValueOnce(new Promise(() => undefined));
    const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal);
    await Promise.resolve();
    push.emit("credential", {});
    if (socketOpened) push.emit("connect", "fixture-push-token");
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await expect(result).resolves.toMatchObject({
      status: "registration_timeout", pushSetupReady: true,
      pushSocketReady: socketOpened, registrationRequested: socketOpened,
    });
  } finally {
    jest.useRealTimers();
  }
});

test("an extended run counts only designated-camera notices and keeps the bounded deadline", async () => {
  jest.useFakeTimers();
  try {
    const { push, mega } = fixture();
    const onRegistered = jest.fn();
    const onNotification = jest.fn();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal, {
      minutes: 120, onRegistered, onNotification,
    });
    await Promise.resolve();
    push.emit("credential", {});
    push.emit("connect", "fixture-push-token");
    await Promise.resolve();
    expect(onRegistered).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(30 * 60_000);
    expect(push.close).not.toHaveBeenCalled();
    const exact = message(Date.now());
    push.emit("message", { ...exact, device_sn: "different" });
    push.emit("message", { ...exact, station_sn: "different" });
    push.emit("message", { ...exact, file_path: undefined });
    expect(onNotification.mock.calls).toEqual([
      [{ scopeMatched: false, clipPathReported: false, thumbnailReported: false }],
      [{ scopeMatched: true, clipPathReported: false, thumbnailReported: true }],
    ]);
    push.emit("message", exact);
    expect(push.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(90 * 60_000);
    await expect(result).resolves.toMatchObject({
      status: "observation_window_ended", cameraNoticeCount: 3, matchingNoticeCount: 2,
      clipPathReported: true, thumbnailReported: true,
    });
    expect(push.close).toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
