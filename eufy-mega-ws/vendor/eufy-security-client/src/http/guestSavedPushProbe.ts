import { guestS380SavedPath, homeBase3RecordingPath } from "../p2p/recording";
import { PushNotificationService } from "../push/service";
import type { PushMessage } from "../push/models";
import type { MegaHTTPApi } from "./megaApi";
import { StorageType } from "./types";

interface SavedPushScope {
  station: string;
  camera: string;
  channel: number;
}

export function guestSavedPushFields(message: PushMessage, scope: SavedPushScope, now: number,
                                    acceptsCover: (url: string) => boolean) {
  if (message.device_sn !== scope.camera || message.station_sn !== scope.station || message.channel !== scope.channel ||
      !Number.isSafeInteger(message.event_time) || message.event_time < now - 15 * 60_000 || message.event_time > now + 5_000 ||
      (message.storage_type !== StorageType.LOCAL && message.storage_type !== StorageType.LOCAL_AND_CLOUD)) return undefined;
  const clipPathReported = typeof message.file_path === "string" &&
    guestS380SavedPath(scope.channel, message.file_path) !== undefined;
  const thumbnailReported = typeof message.pic_url === "string" && acceptsCover(message.pic_url);
  return { clipPathReported, thumbnailReported };
}

export function guestSavedPushReferenceForm(filePath: string, acceptsVendorUrl: (url: string) => boolean) {
  if (!filePath) return "none";
  if (/^\d{14}$/.test(filePath)) return "timestamp_name";
  const stationChannel = /^\/zx\/(?:emmcdata|hdd_data[01])\/Camera(\d{2})\//.exec(filePath)?.[1];
  if (stationChannel !== undefined && homeBase3RecordingPath(Number(stationChannel), filePath) !== undefined) {
    return "s380_absolute";
  }
  if (filePath.startsWith("/")) return "other_absolute";
  if (/^https:\/\//i.test(filePath)) return acceptsVendorUrl(filePath) ? "vendor_https" : "other_https";
  return "other";
}

function guestSavedPushPathStructure(filePath: string, noticeChannel: number | undefined) {
  if (!filePath.startsWith("/") || filePath.length > 2048) return undefined;

  // Only enumerated roots and extensions are safe to log. Unknown components
  // can contain arbitrary provider text and are deliberately collapsed.
  const parts = filePath.split("/").filter(Boolean);
  const [root, volume] = parts;
  const referenceRoot = root === "zx" || root === "mnt" || root === "media" ? root : root ? "other" : "none";
  const knownVolume = volume === "emmcdata" || volume === "hdd_data0" || volume === "hdd_data1";
  const referenceVolume = knownVolume ? volume : /^hdd_data\d{1,3}$/.test(volume ?? "") ? "other_hdd" : volume ? "other" : "none";
  const extension = /\.([^./]+)$/.exec(parts.at(-1) ?? "")?.[1].toLowerCase();
  const allowedExtensions = ["zxvideo", "mp4", "mov", "jpg", "jpeg", "png", "webp"];
  const referenceExt = !extension ? "none" : allowedExtensions.includes(extension) ? extension : "other";

  const cameraFolders = parts.slice(0, -1).flatMap(part => {
    const match = /^Camera(\d{2})$/.exec(part);
    return match ? [Number(match[1])] : [];
  });
  const folderChannel = cameraFolders.length === 0 ? "absent" : cameraFolders.length > 1 ? "ambiguous" :
    noticeChannel === undefined || !Number.isInteger(noticeChannel) || noticeChannel < 0 || noticeChannel > 99
      ? "notice_channel_missing" : cameraFolders[0] === noticeChannel ? "match" : "mismatch";

  const month = parts.at(-3) ?? "";
  const stamp = parts.at(-2) ?? "";
  const filename = parts.at(-1) ?? "";
  const filenameStem = filename.replace(/\.[^.]*$/, "");
  const validStamp = /^\d{14}$/.test(stamp);
  return {
    referenceRoot, referenceVolume, referenceExt, referencePartCount: parts.length, folderChannel,
    supportedRecordingRoot: root === "zx" && knownVolume,
    cameraFolderPresent: cameraFolders.length > 0,
    cameraFolderMatchesNotice: folderChannel === "match",
    monthMatchesStamp: /^\d{6}$/.test(month) && validStamp && stamp.startsWith(month),
    filenameMatchesStamp: validStamp && filenameStem === stamp,
    zxvideoExtension: filename.endsWith(".zxvideo"),
    recordingLayoutMatches: parts.length === 6 && /^Camera\d{2}$/.test(parts[2]) &&
      filePath === "/" + parts.join("/"),
  };
}

export function guestSavedPushNotice(message: PushMessage, scope: SavedPushScope,
                                     acceptsVendorUrl: (url: string) => boolean) {
  if (message.device_sn !== scope.camera) return undefined;
  const filePath = typeof message.file_path === "string" ? message.file_path.trim() : "";
  const storage = message.storage_type;
  const storageType = typeof storage === "number" && Number.isInteger(storage) && storage >= 0 && storage <= 255
    ? storage : null;
  const filePathForm = guestSavedPushReferenceForm(filePath, acceptsVendorUrl);
  const hubMatch = !message.station_sn ? "missing" : message.station_sn === scope.station ? "match" : "mismatch";
  const noticeChannelMatch = message.channel === undefined ? "missing" : message.channel === scope.channel ? "match" : "mismatch";
  const pathChannelMatch = filePathForm !== "s380_absolute" ? "unavailable" :
    homeBase3RecordingPath(scope.channel, filePath) !== undefined ? "match" : "mismatch";
  const stationPath = hubMatch === "match" && noticeChannelMatch === "match" && pathChannelMatch === "match";
  const structure = guestSavedPushPathStructure(filePath, message.channel);
  // This classifies a provider reference. It does not make the path downloadable.
  const alternateVolumeRecordingReference =
    (storageType === StorageType.LOCAL || storageType === StorageType.LOCAL_AND_CLOUD) &&
    hubMatch === "match" && noticeChannelMatch === "match" &&
    structure?.referenceRoot === "zx" && structure.referenceVolume === "other_hdd" &&
    structure.recordingLayoutMatches && structure.cameraFolderMatchesNotice &&
    structure.monthMatchesStamp && structure.filenameMatchesStamp && structure.zxvideoExtension;
  return {
    notificationArrived: true,
    filePathPresent: filePath.length > 0,
    thumbnailPresent: typeof message.pic_url === "string" && message.pic_url.trim().length > 0,
    storageType,
    filePathSource: !filePath ? "none" : stationPath ? "s380" : acceptsVendorUrl(filePath) ? "cloud" : "unclassified",
    filePathForm,
    hubMatch,
    noticeChannelMatch,
    pathChannelMatch,
    ...(message.guest_compact_recording_stamp === true ? { compactRecordingStampReported: true } : {}),
    ...(alternateVolumeRecordingReference ? { alternateVolumeRecordingReference: true } : {}),
    ...structure,
  };
}

/** Counts only, so a quiet camera can be told apart from a listener that no longer receives anything. */
export interface GuestPushLiveness {
  minutesSinceRegistration: number;
  receivedCount: number;
  cameraNoticeCount: number;
  otherDeviceCount: number;
  minutesSinceLastPush: number | null;
  socketOpen: boolean;
}

export const GUEST_PUSH_LIVENESS_INTERVAL_MS = 15 * 60_000;

interface ObservationOptions {
  minutes: number;
  continuous?: true;
  onRegistered?: () => void;
  onLiveness?: (report: GuestPushLiveness) => void;
  onNotification?: (report: NonNullable<ReturnType<typeof guestSavedPushNotice>> & {
    recordingAdmission: "event_scope_or_metadata" | "invalid_reference" | "outside_download_window" |
      "session_unavailable" | "eligible";
  }) => void;
  onCover?: (cover: { path: string; time: number }) => void;
  onRecording?: (recording: { path: string; eventTime: number }) => void;
}

export interface GuestSavedPushObservation {
  status: string; clipPathReported?: boolean; thumbnailReported?: boolean; vendorCode?: number;
  pushSetupReady?: boolean; pushSocketReady?: boolean; registrationRequested?: boolean;
  registrationCompleted: boolean; listenerStayedConnected: boolean; notificationArrived: boolean;
  registrationStage?: "mega_register" | "security_register" | "security_check";
  cameraNoticeCount?: number; matchingNoticeCount?: number; receivedCount?: number;
}

/** One passive observation window with a new, independent push registration. */
export async function observeGuestSavedPush(mega: MegaHTTPApi, scope: SavedPushScope,
                                            acceptsCover: (url: string) => boolean, signal: AbortSignal,
                                            options: ObservationOptions = { minutes: 10 }): Promise<GuestSavedPushObservation> {
  if (signal.aborted) return { status: "cancelled", registrationCompleted: false, listenerStayedConnected: false, notificationArrived: false };
  const push = await PushNotificationService.initialize(true);
  if (signal.aborted) return { status: "cancelled", registrationCompleted: false, listenerStayedConnected: false, notificationArrived: false };
  return new Promise<GuestSavedPushObservation>(resolve => {
    let closed = false;
    let pushSetupReady = false;
    let pushSocketReady = false;
    let socketClosed = false;
    let registrationRequested = false;
    let registered = false;
    let registrationStage: "mega_register" | "security_register" | "security_check" | undefined;
    const registration = new AbortController();
    let registrationToken: string | undefined;
    let registering = false;
    let cameraNoticeCount = 0;
    let matchingNoticeCount = 0;
    let receivedCount = 0;
    let lastReceivedAt = 0;
    let registeredAt = 0;
    let livenessTimer: ReturnType<typeof setInterval> | undefined;
    let clipPathReported = false;
    let thumbnailReported = false;
    const finish = (status: string, vendorCode?: number) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearInterval(livenessTimer);
      registration.abort();
      signal.removeEventListener("abort", cancel);
      push.removeAllListeners("credential");
      push.removeAllListeners("connect");
      push.removeAllListeners("close");
      push.removeAllListeners("message");
      push.close();
      resolve({
        status, clipPathReported, thumbnailReported, vendorCode,
        pushSetupReady, pushSocketReady, registrationRequested,
        registrationCompleted: registered,
        listenerStayedConnected: registered && pushSocketReady && !socketClosed && status === "observation_window_ended",
        notificationArrived: cameraNoticeCount > 0,
        ...(registrationStage ? { registrationStage } : {}),
        ...(options.minutes > 10 ? { cameraNoticeCount, matchingNoticeCount } : {}),
        ...(options.onLiveness ? { receivedCount } : {}),
      });
    };
    const cancel = () => finish("cancelled");
    const duration = options.minutes * 60_000;
    const observationDeadline = Date.now() + duration;
    let timer = setTimeout(() => finish(registered ? "observation_window_ended" : "registration_timeout"), 10 * 60_000);
    signal.addEventListener("abort", cancel, { once: true });
    push.once("credential", () => { pushSetupReady = true; });
    push.on("close", () => {
      if (pushSocketReady) {
        socketClosed = true;
        if (options.continuous) finish("listener_disconnected");
      }
    });
    const register = (token: string) => {
      pushSocketReady = true;
      if (closed || signal.aborted || !mega.hasValidSession()) return finish("guest_session_unavailable");
      if (token === registrationToken) return;
      if (registering) return finish("registration_changed");
      registrationToken = token;
      registering = true;
      registered = false;
      if (options.continuous) {
        clearTimeout(timer);
        timer = setTimeout(() => finish("registration_timeout"), 10 * 60_000);
      }
      registrationRequested = true;
      void mega.registerGuestSavedPushToken(token, registration.signal).then(result => {
        if (closed) return;
        registering = false;
        registrationStage = result.stage;
        if (result.status !== "registered") return finish(result.status, result.vendorCode);
        registered = true;
        clearTimeout(timer);
        if (!options.continuous) {
          timer = setTimeout(() => finish("observation_window_ended"), Math.max(0, observationDeadline - Date.now()));
        }
        options.onRegistered?.();
        if (options.onLiveness && !livenessTimer) {
          registeredAt = Date.now();
          livenessTimer = setInterval(() => {
            if (closed) return;
            const now = Date.now();
            options.onLiveness?.({
              minutesSinceRegistration: Math.round((now - registeredAt) / 60_000),
              receivedCount,
              cameraNoticeCount,
              otherDeviceCount: receivedCount - cameraNoticeCount,
              minutesSinceLastPush: lastReceivedAt ? Math.round((now - lastReceivedAt) / 60_000) : null,
              socketOpen: pushSocketReady && !socketClosed,
            });
          }, GUEST_PUSH_LIVENESS_INTERVAL_MS);
          livenessTimer.unref?.();
        }
      }).catch(() => finish("registration_failed"));
    };
    if (options.continuous) push.on("connect", register);
    else push.once("connect", register);
    push.on("message", message => {
      if (closed || !registered) return;
      receivedCount++;
      lastReceivedAt = Date.now();
      if (message.device_sn !== scope.camera) return;
      cameraNoticeCount++;
      const now = Date.now();
      const fields = guestSavedPushFields(message, scope, now, acceptsCover);
      if (fields) matchingNoticeCount++;
      const recordingPath = fields?.clipPathReported ? message.file_path : undefined;
      const recordingInWindow = message.event_time >= now - 120_000 && message.event_time <= now;
      const sessionValid = fields !== undefined && mega.hasValidSession();
      const recordingAdmission = !fields ? "event_scope_or_metadata" :
        !recordingPath ? "invalid_reference" :
        !recordingInWindow ? "outside_download_window" :
        !sessionValid ? "session_unavailable" : "eligible";
      const notice = guestSavedPushNotice(message, scope, acceptsCover);
      if (notice) options.onNotification?.({ ...notice, recordingAdmission });
      if (!fields) return;
      clipPathReported ||= fields.clipPathReported;
      thumbnailReported ||= fields.thumbnailReported;
      if (fields.thumbnailReported && typeof message.pic_url === "string" && sessionValid) {
        options.onCover?.({ path: message.pic_url, time: Math.trunc(message.event_time / 1000) });
      }
      if (recordingPath && recordingAdmission === "eligible") {
        options.onRecording?.({ path: recordingPath, eventTime: message.event_time });
      }
    });
    void push.open().then(credentials => {
      if (!credentials) finish("push_client_unavailable");
    }).catch(() => finish("push_client_unavailable")).finally(() => {
      if (closed) push.close();
    });
  });
}
