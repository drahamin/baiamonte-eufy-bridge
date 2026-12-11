import { homeBase3RecordingPath } from "../p2p/recording";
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
  const clipPathReported = typeof message.file_path === "string" && message.file_path.startsWith("/") &&
    homeBase3RecordingPath(scope.channel, message.file_path) !== undefined;
  const thumbnailReported = typeof message.pic_url === "string" && acceptsCover(message.pic_url);
  return { clipPathReported, thumbnailReported };
}

/** One passive observation window with a new, independent push registration. */
export async function observeGuestSavedPush(mega: MegaHTTPApi, scope: SavedPushScope,
                                            acceptsCover: (url: string) => boolean, signal: AbortSignal) {
  if (signal.aborted) return { status: "cancelled" };
  const push = await PushNotificationService.initialize(true);
  if (signal.aborted) return { status: "cancelled" };
  return new Promise<{
    status: string; clipPathReported?: boolean; thumbnailReported?: boolean; vendorCode?: number;
    pushSetupReady: boolean; pushSocketReady: boolean; registrationRequested: boolean;
  }>(resolve => {
    let closed = false;
    let pushSetupReady = false;
    let pushSocketReady = false;
    let registrationRequested = false;
    let registered = false;
    let clipPathReported = false;
    let thumbnailReported = false;
    const finish = (status: string, vendorCode?: number) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      push.removeAllListeners("credential");
      push.removeAllListeners("connect");
      push.removeAllListeners("message");
      push.close();
      resolve({
        status, clipPathReported, thumbnailReported, vendorCode,
        pushSetupReady, pushSocketReady, registrationRequested,
      });
    };
    const cancel = () => finish("cancelled");
    const timer = setTimeout(() => finish(registered ? "observation_window_ended" : "registration_timeout"), 10 * 60_000);
    signal.addEventListener("abort", cancel, { once: true });
    push.once("credential", () => { pushSetupReady = true; });
    push.once("connect", (token: string) => {
      pushSocketReady = true;
      if (closed || signal.aborted || !mega.hasValidSession()) return finish("guest_session_unavailable");
      registrationRequested = true;
      void mega.registerPushToken(token).then(result => {
        if (closed) return;
        if (result.code !== 0) return finish("registration_rejected", result.code);
        registered = true;
      }).catch(() => finish("registration_failed"));
    });
    push.on("message", message => {
      if (closed || !registered) return;
      const fields = guestSavedPushFields(message, scope, Date.now(), acceptsCover);
      if (!fields) return;
      clipPathReported ||= fields.clipPathReported;
      thumbnailReported ||= fields.thumbnailReported;
      if (fields.clipPathReported && fields.thumbnailReported) finish("matched_event");
    });
    void push.open().then(credentials => {
      if (!credentials) finish("push_client_unavailable");
    }).catch(() => finish("push_client_unavailable")).finally(() => {
      if (closed) push.close();
    });
  });
}
