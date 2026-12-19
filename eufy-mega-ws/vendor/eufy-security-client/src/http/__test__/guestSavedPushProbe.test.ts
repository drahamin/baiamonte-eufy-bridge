import { EventEmitter } from "node:events";
import { InternalLogger, LogLevel, rootMainLogger, setLoggingLevel } from "../../logging";
import { PushNotificationService } from "../../push/service";
import type { PushMessage } from "../../push/models";
import {
  guestSavedPushFields, guestSavedPushNotice, guestSavedPushReferenceForm, guestSavedRecordingReference, observeGuestSavedPush,
} from "../guestSavedPushProbe";
import type { MegaHTTPApi } from "../megaApi";
import { StorageType } from "../types";

jest.mock("../../push/service", () => ({
  PushNotificationService: { initialize: jest.fn() },
}));

const scope = { station: "fixture-station", camera: "fixture-camera", channel: 2 };
const cover = "https://vendor.example.test/fixture";
const acceptsCover = (url: string) => url === cover;
const fixturePathStructure = {
  referenceRoot: "zx", referenceVolume: "hdd_data0", referenceExt: "zxvideo",
  referencePartCount: 6, folderChannel: "match",
  supportedRecordingRoot: true, cameraFolderPresent: true, cameraFolderMatchesNotice: true,
  monthMatchesStamp: true, filenameMatchesStamp: true, zxvideoExtension: true, recordingLayoutMatches: true,
};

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
  const registerGuestSavedPushToken = jest.fn().mockResolvedValue({ stage: "security_check", status: "registered" });
  const mega = { hasValidSession: () => true, registerGuestSavedPushToken } as unknown as MegaHTTPApi;
  return { push, registerGuestSavedPushToken, mega };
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

test("classifies an alternate HDD reference without exposing it or admitting a download path", () => {
  const now = Date.now();
  const exact = message(now);
  const path = exact.file_path!.replace("/hdd_data0/", "/hdd_data123/");
  const alternate = { ...exact, file_path: path, guest_compact_recording_stamp: true };
  const notice = guestSavedPushNotice(alternate, scope, acceptsCover);
  expect(notice).toMatchObject({
    compactRecordingStampReported: true,
    alternateVolumeRecordingReference: true,
    supportedRecordingRoot: false,
    filePathSource: "unclassified",
  });
  expect(JSON.stringify(notice)).not.toContain(path);
  expect(guestSavedPushFields(alternate, scope, now, acceptsCover)?.clipPathReported).toBe(false);
  for (const changed of [
    { station_sn: "other" }, { channel: 3 }, { storage_type: StorageType.CLOUD },
    { file_path: path.replace("/202612/", "/202611/") },
    { file_path: path.replace("Camera02", "Camera03") },
    { file_path: path.replace("/zx/", "/media/") },
  ]) {
    expect(guestSavedPushNotice({ ...alternate, ...changed }, scope, acceptsCover))
      .not.toHaveProperty("alternateVolumeRecordingReference");
  }
});

test("registers once on the isolated Guest client and returns only field presence", async () => {
  jest.useFakeTimers();
  try {
    const { push, mega, registerGuestSavedPushToken } = fixture();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal);
    await Promise.resolve();
    push.emit("credential", {});
    push.emit("connect", "fixture-push-token");
    push.emit("connect", "other-token");
    await Promise.resolve();
    push.emit("message", message(Date.now()));
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await expect(result).resolves.toMatchObject({
      registrationStage: "security_check", status: "observation_window_ended", clipPathReported: true, thumbnailReported: true,
      pushSetupReady: true, pushSocketReady: true, registrationRequested: true,
      registrationCompleted: true, listenerStayedConnected: true, notificationArrived: true,
    });
    expect(PushNotificationService.initialize).toHaveBeenLastCalledWith(true);
    expect(registerGuestSavedPushToken.mock.calls).toEqual([["fixture-push-token", expect.any(AbortSignal)]]);
    expect(push.close).toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test("forwards only a fresh thumbnail on the registered Guest camera, hub and channel", async () => {
  const { push, mega } = fixture();
  const controller = new AbortController();
  const onCover = jest.fn();
  const onNotification = jest.fn();
  const onRecording = jest.fn();
  const result = observeGuestSavedPush(mega, scope, acceptsCover, controller.signal, {
    minutes: 10, onCover, onNotification, onRecording,
  });
  try {
    const now = Date.now();
    const exact = message(now);
    await Promise.resolve();
    push.emit("message", exact);
    push.emit("connect", "fixture-push-token");
    await Promise.resolve();
    for (const rejected of [
      { device_sn: "other" }, { station_sn: "other" }, { channel: 3 },
      { event_time: now - 16 * 60_000 }, { pic_url: undefined },
      { pic_url: "https://other.invalid/thumbnail" }, { storage_type: StorageType.CLOUD },
    ]) push.emit("message", { ...exact, ...rejected });
    expect(onCover).not.toHaveBeenCalled();
    push.emit("message", exact);
    expect(onCover.mock.calls).toEqual([[{ path: cover, time: Math.trunc(now / 1000) }]]);
    expect(onRecording.mock.calls.at(-1)).toEqual([{ path: exact.file_path, eventTime: now, inferred: false }]);
    expect(JSON.stringify(onNotification.mock.calls)).not.toContain(cover);
    controller.abort();
    push.emit("message", exact);
    expect(onCover).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
    await result;
  }
});

test("continuous mode keeps receiving after the diagnostic window and renews a changed token", async () => {
  jest.useFakeTimers();
  const controller = new AbortController();
  try {
    const { push, mega, registerGuestSavedPushToken } = fixture();
    const onNotification = jest.fn();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, controller.signal, {
      minutes: 10, continuous: true, onNotification,
    });
    await Promise.resolve();
    push.emit("connect", "first-token");
    push.emit("connect", "first-token");
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(11 * 60_000);
    push.emit("message", message(Date.now()));
    expect(onNotification).toHaveBeenCalledTimes(1);
    push.emit("connect", "renewed-token");
    await Promise.resolve();
    expect(registerGuestSavedPushToken.mock.calls.map(([token]) => token)).toEqual(["first-token", "renewed-token"]);
    push.emit("close");
    await expect(result).resolves.toMatchObject({ status: "listener_disconnected", registrationCompleted: true });
    expect(push.close).toHaveBeenCalled();
  } finally {
    controller.abort();
    jest.useRealTimers();
  }
});

test("cancels a pending startup without sending a later registration", async () => {
  const { push, mega, registerGuestSavedPushToken } = fixture();
  let completeOpen: (value: object) => void = () => undefined;
  push.open.mockReturnValueOnce(new Promise(resolve => { completeOpen = resolve; }));
  const controller = new AbortController();
  const result = observeGuestSavedPush(mega, scope, acceptsCover, controller.signal);
  await Promise.resolve();
  controller.abort();
  push.emit("connect", "late-token");
  completeOpen({});
  await expect(result).resolves.toMatchObject({ status: "cancelled" });
  expect(registerGuestSavedPushToken).not.toHaveBeenCalled();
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
    await expect(result).resolves.toMatchObject({
      registrationStage: "security_check", status: "observation_window_ended", clipPathReported: true, thumbnailReported: true,
      pushSetupReady: true, pushSocketReady: true, registrationRequested: true,
    });
  } finally {
    jest.useRealTimers();
  }
});


test.each([false, true])("registration timeout reports whether the push socket opened (%s)", async socketOpened => {
  jest.useFakeTimers();
  try {
    const { push, mega, registerGuestSavedPushToken } = fixture();
    registerGuestSavedPushToken.mockReturnValueOnce(new Promise(() => undefined));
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
      [{ notificationArrived: true, filePathPresent: true, thumbnailPresent: true, storageType: 1, filePathSource: "unclassified", filePathForm: "s380_absolute", hubMatch: "mismatch", noticeChannelMatch: "match", pathChannelMatch: "match",
         ...fixturePathStructure }],
      [{ notificationArrived: true, filePathPresent: false, thumbnailPresent: true, storageType: 1, filePathSource: "none", filePathForm: "none", hubMatch: "match", noticeChannelMatch: "match", pathChannelMatch: "unavailable" }],
    ]);
    push.emit("message", exact);
    expect(push.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(90 * 60_000);
    await expect(result).resolves.toMatchObject({
      registrationStage: "security_check", status: "observation_window_ended", cameraNoticeCount: 3, matchingNoticeCount: 2,
      clipPathReported: true, thumbnailReported: true,
    });
    expect(push.close).toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});


test("reports field presence and storage source without exposing values", () => {
  const exact = message(Date.now());
  expect(guestSavedPushNotice(exact, scope, acceptsCover)).toEqual({
    notificationArrived: true, filePathPresent: true, thumbnailPresent: true, storageType: 1, filePathSource: "s380", filePathForm: "s380_absolute",
      hubMatch: "match", noticeChannelMatch: "match", pathChannelMatch: "match", ...fixturePathStructure,
  });
  expect(guestSavedPushNotice({ ...exact, file_path: cover, storage_type: StorageType.CLOUD }, scope, acceptsCover)).toEqual({
    notificationArrived: true, filePathPresent: true, thumbnailPresent: true, storageType: 2, filePathSource: "cloud", filePathForm: "vendor_https",
    hubMatch: "match", noticeChannelMatch: "match", pathChannelMatch: "unavailable",
  });
  expect(guestSavedPushNotice({ ...exact, station_sn: "other" }, scope, acceptsCover)?.filePathSource).toBe("unclassified");
  expect(guestSavedPushNotice({ ...exact, device_sn: "other" }, scope, acceptsCover)).toBeUndefined();
});

test("reports a broken connection separately from completed registration", async () => {
  jest.useFakeTimers();
  try {
    const { push, mega } = fixture();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, new AbortController().signal);
    await Promise.resolve();
    push.emit("connect", "fixture-push-token");
    await Promise.resolve();
    push.emit("close");
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await expect(result).resolves.toMatchObject({
      registrationCompleted: true, listenerStayedConnected: false, notificationArrived: false,
    });
  } finally {
    jest.useRealTimers();
  }
});


test("notification flags survive the actual client log redactor", () => {
  const priorLogger = InternalLogger.logger;
  const info = jest.fn();
  const discard = jest.fn();
  InternalLogger.logger = { trace: discard, debug: discard, info, warn: discard, error: discard };
  setLoggingLevel("main", LogLevel.Info);
  try {
    const report = guestSavedPushNotice(message(Date.now()), scope, acceptsCover);
    rootMainLogger.info("Separate Guest saved push observation", report);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("Separate Guest saved push observation"), {
      notificationArrived: true, filePathPresent: true, thumbnailPresent: true, storageType: 1, filePathSource: "s380", filePathForm: "s380_absolute",
      hubMatch: "match", noticeChannelMatch: "match", pathChannelMatch: "match", ...fixturePathStructure,
    });
  } finally {
    setLoggingLevel("main", LogLevel.Off);
    InternalLogger.logger = priorLogger;
  }
});


test("classifies only the recording reference form without disclosing its contents", () => {
  expect(guestSavedPushReferenceForm("20261212091756", acceptsCover)).toBe("timestamp_name");
  expect(guestSavedPushReferenceForm("/zx/hdd_data0/Camera03/202612/20261212091756/20261212091756.zxvideo", acceptsCover)).toBe("s380_absolute");
  expect(guestSavedPushReferenceForm("/other/root/example.mp4", acceptsCover)).toBe("other_absolute");
  expect(guestSavedPushReferenceForm("https://untrusted.example.test/file", acceptsCover)).toBe("other_https");
  const notice = guestSavedPushNotice({ ...message(Date.now()), file_path: "20261212091756" }, scope, acceptsCover);
  expect(notice).toMatchObject({ filePathSource: "unclassified", filePathForm: "timestamp_name" });
  expect(JSON.stringify(notice)).not.toContain("20261212091756");
});

test("separates notice metadata mismatches from the embedded recording-path channel", () => {
  const exact = message(Date.now());
  expect(guestSavedPushNotice({ ...exact, station_sn: undefined, channel: undefined }, scope, acceptsCover)).toMatchObject({
    filePathSource: "unclassified", hubMatch: "missing", noticeChannelMatch: "missing", pathChannelMatch: "match",
  });
  const foreignPath = "/zx/hdd_data0/Camera04/202612/20261212091756/20261212091756.zxvideo";
  expect(guestSavedPushNotice({ ...exact, file_path: foreignPath }, scope, acceptsCover)).toMatchObject({
    filePathSource: "unclassified", filePathForm: "s380_absolute", hubMatch: "match",
    noticeChannelMatch: "match", pathChannelMatch: "mismatch",
  });
  expect(guestSavedPushNotice({ ...exact, channel: 4 }, scope, acceptsCover)).toMatchObject({
    filePathSource: "unclassified", noticeChannelMatch: "mismatch", pathChannelMatch: "match",
  });
});

test.each([
  ["/zx/hdd_data2/Camera04/nested/clip.zxvideo", 2,
    { referenceRoot: "zx", referenceVolume: "other_hdd", referenceExt: "zxvideo", referencePartCount: 5, folderChannel: "mismatch" }],
  ["/mnt/custom/Camera02/private/preview.JPG", 2,
    { referenceRoot: "mnt", referenceVolume: "other", referenceExt: "jpg", referencePartCount: 5, folderChannel: "match" }],
  ["/private-spelling/private-volume/opaque.private-extension", 2,
    { referenceRoot: "other", referenceVolume: "other", referenceExt: "other", referencePartCount: 3, folderChannel: "absent" }],
  ["/media/Camera02/Camera03/body", 2,
    { referenceRoot: "media", referenceVolume: "other", referenceExt: "none", referencePartCount: 4, folderChannel: "ambiguous" }],
  ["/zx/emmcdata/Camera02/body", undefined,
    { referenceRoot: "zx", referenceVolume: "emmcdata", referenceExt: "none", referencePartCount: 4, folderChannel: "notice_channel_missing" }],
] as const)("reports safe path structure for an unrecognized absolute reference", (filePath, channel, structure) => {
  const report = guestSavedPushNotice({ ...message(Date.now()), channel, file_path: filePath }, scope, acceptsCover);
  expect(report).toMatchObject({ filePathSource: "unclassified", filePathForm: "other_absolute", ...structure });
  for (const value of [filePath, "private-volume", "private-extension", "opaque"]) {
    expect(JSON.stringify(report)).not.toContain(value);
  }
});

test("does not attach structural fields to a timestamp, URL, or oversized reference", () => {
  const exact = message(Date.now());
  for (const ref of ["20261212091756", cover, "/" + "x".repeat(2048)]) {
    const report = guestSavedPushNotice({ ...exact, file_path: ref }, scope, acceptsCover);
    expect(report).not.toHaveProperty("referenceRoot");
    expect(report).not.toHaveProperty("referencePartCount");
  }
});

test.each([
  ["only the folder channel", "/zx/hdd_data0/Camera04/202612/20261210120000/20261210120000.zxvideo", "cameraFolderMatchesNotice"],
  ["only the root", "/zx/hdd_data2/Camera02/202612/20261210120000/20261210120000.zxvideo", "supportedRecordingRoot"],
  ["only the month", "/zx/hdd_data0/Camera02/202611/20261210120000/20261210120000.zxvideo", "monthMatchesStamp"],
  ["only the filename stamp", "/zx/hdd_data0/Camera02/202612/20261210120000/20261210120001.zxvideo", "filenameMatchesStamp"],
  ["only the extension", "/zx/hdd_data0/Camera02/202612/20261210120000/20261210120000.jpg", "zxvideoExtension"],
  ["only the separators", "/zx/hdd_data0/Camera02//202612/20261210120000/20261210120000.zxvideo", "recordingLayoutMatches"],
] as const)("isolates %s from the other S380 parser conditions", (_, filePath, rejected) => {
  const report = guestSavedPushNotice({ ...message(Date.now()), file_path: filePath }, scope, acceptsCover);
  const conditions = {
    supportedRecordingRoot: true, cameraFolderPresent: true, cameraFolderMatchesNotice: true,
    monthMatchesStamp: true, filenameMatchesStamp: true, zxvideoExtension: true, recordingLayoutMatches: true,
  };
  expect(report).toMatchObject({ ...conditions, [rejected]: false, filePathSource: "unclassified" });
  expect(JSON.stringify(report)).not.toContain(filePath);
});

test("keeps missing CameraNN separate from an incorrectly positioned folder", () => {
  const exact = message(Date.now());
  expect(guestSavedPushNotice({ ...exact,
    file_path: "/zx/emmcdata/camera02/202612/20261210120000/20261210120000.zxvideo",
  }, scope, acceptsCover)).toMatchObject({
    cameraFolderPresent: false, cameraFolderMatchesNotice: false, recordingLayoutMatches: false,
  });
  expect(guestSavedPushNotice({ ...exact,
    file_path: "/zx/emmcdata/extra/Camera02/202612/20261210120000/20261210120000.zxvideo",
  }, scope, acceptsCover)).toMatchObject({
    cameraFolderPresent: true, cameraFolderMatchesNotice: true, recordingLayoutMatches: false,
  });
});

test("reports the recording extension even when the other path segments are missing", () => {
  const report = guestSavedPushNotice({ ...message(Date.now()), file_path: "/tmp/clip.zxvideo" }, scope, acceptsCover);
  expect(report).toMatchObject({
    referencePartCount: 2, zxvideoExtension: true, monthMatchesStamp: false,
    filenameMatchesStamp: false, recordingLayoutMatches: false,
  });
});

describe("compact Guest recording stamps", () => {
  const stamp = "20261210120000";
  const expanded = "/zx/emmcdata/Camera02/202612/20261210120000/20261210120000.zxvideo";
  const compact = (eventTime: number): PushMessage => ({
    ...message(eventTime), file_path: undefined, guest_compact_recording_stamp: true, guest_recording_stamp: stamp,
  });

  test("resolves a stamp-only notice to the verified channel's recording path", () => {
    const now = Date.now();
    expect(guestSavedRecordingReference(compact(now), scope.channel)).toEqual({ path: expanded, source: "compact_stamp" });
    expect(guestSavedRecordingReference(compact(now), 3)?.path).toContain("/Camera03/");
    expect(guestSavedPushFields(compact(now), scope, now, acceptsCover)?.clipPathReported).toBe(true);
    for (const invalid of ["2026121012000", stamp + "0", "2026121012000x", ""]) {
      expect(guestSavedRecordingReference({ ...compact(now), guest_recording_stamp: invalid }, scope.channel)).toBeUndefined();
    }
  });

  test("prefers a reported full path and never mixes it with the stamp", () => {
    const now = Date.now();
    const both = { ...compact(now), file_path: message(now).file_path };
    expect(guestSavedRecordingReference(both, scope.channel)).toEqual({ path: both.file_path, source: "reported_path" });
    expect(guestSavedRecordingReference({ ...both, file_path: "/etc/passwd" }, scope.channel)).toBeUndefined();
  });

  test("reports the path source without disclosing the stamp", () => {
    const notice = guestSavedPushNotice(compact(Date.now()), scope, acceptsCover);
    expect(notice).toMatchObject({ compactStampRecordingPath: true, filePathPresent: false });
    expect(JSON.stringify(notice)).not.toContain(stamp);
    expect(guestSavedPushNotice({ ...compact(Date.now()), channel: 3 }, scope, acceptsCover)).not.toHaveProperty("compactStampRecordingPath");
  });

  test("starts a download for a fresh stamp-only notice", async () => {
    const { push, mega } = fixture();
    const controller = new AbortController();
    const onRecording = jest.fn();
    const result = observeGuestSavedPush(mega, scope, acceptsCover, controller.signal, { minutes: 10, onRecording });
    try {
      await Promise.resolve();
      push.emit("connect", "fixture-push-token");
      await Promise.resolve();
      const now = Date.now();
      push.emit("message", compact(now));
      expect(onRecording.mock.calls).toEqual([[{ path: expanded, eventTime: now, inferred: true }]]);
    } finally {
      controller.abort();
      await result;
    }
  });
});
