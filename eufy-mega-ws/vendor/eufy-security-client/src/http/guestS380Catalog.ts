import { P2PClientProtocol, P2P_CONNECTION_TIMEOUT_MS, S380_GUEST_CATALOG_CHANNEL, S380_GUEST_DATE_CHANNEL } from "../p2p/session";
import type { DatabaseQueryByDate, DatabaseQueryLocal, P2PCloseReason, StreamMetadata } from "../p2p/interfaces";
import type { CommandResult, CustomData } from "../p2p/models";
import { guestS380SavedPath, homeBase3RecordingPath } from "../p2p/recording";
import { CommandType, DatabaseReturnCode, FilterStorageType } from "../p2p/types";
import type { MegaHTTPApi } from "./megaApi";
import { DeviceType } from "./types";
import type { Readable } from "node:stream";
import { MAX_GUEST_MEDIA_BYTES, type CompletedGuestMedia } from "./guestSavedMedia";

export interface GuestS380CatalogTarget {
  stationSerial: string;
  cameraSerial: string;
  channel: number;
  p2pDid: string;
  cloudRoute: string;
  category?: string;
  memberType: unknown;
  memberUserId: unknown;
  cipherSelector?: string;
  /** Account label for the saved-download command only. Defaults to the Guest member id. */
  accountLabel?: string;
}

export interface GuestS380DateScope {
  cameras: readonly string[];
  startDate: string;
  endDate: string;
  targetMinute: number;
  stationOffset?: string;
}

interface CatalogProbeResult extends Partial<CatalogResult> {
  key: string;
  vendorCode?: number;
  progress?: ReturnType<P2PClientProtocol["getGuestCatalogConnectionProgress"]> & {
    cipherLookup?: string;
    cipherCode?: number;
  };
  saved?: SavedDownloadObservation;
}

interface SavedDownloadObservation {
  outcome: string;
  commandCode?: number;
  videoBytes: number;
  endMarker: boolean;
}

interface GuestSavedTransfer {
  path: string;
  signal: AbortSignal;
  onMedia?: (media: CompletedGuestMedia) => void;
}

export async function probeGuestS380Catalog(mega: MegaHTTPApi, target: GuestS380CatalogTarget,
                                            dateScope?: GuestS380DateScope,
                                            saved?: GuestSavedTransfer): Promise<CatalogProbeResult> {
  if (!/^[A-Z0-9]{8,32}$/.test(target.cameraSerial) || target.cameraSerial === target.stationSerial ||
      !Number.isInteger(target.channel) || target.channel < 0 || target.channel > 99) return { key: "invalid_camera_scope" };
  if (saved && (dateScope || saved.signal.aborted || !guestS380SavedPath(target.channel, saved.path))) {
    return { key: "invalid_recording_scope" };
  }
  if (dateScope) {
    const { cameras, startDate, endDate, targetMinute } = dateScope;
    const from = calendarDate(startDate);
    const until = calendarDate(endDate);
    if (!from || !until || until - from !== 86_400_000 || !Number.isSafeInteger(targetMinute) ||
        targetMinute % 60_000 !== 0 || targetMinute < from - 86_400_000 || targetMinute >= until + 86_400_000 ||
        (dateScope.stationOffset !== undefined && !/^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(dateScope.stationOffset)) ||
        !cameras.length || cameras.length > 32 || new Set(cameras).size !== cameras.length ||
        !cameras.includes(target.cameraSerial) ||
        cameras.some(camera => !/^[A-Z0-9]{8,32}$/.test(camera) || camera === target.stationSerial)) {
      return { key: "invalid_camera_scope" };
    }
    dateScope = { ...dateScope, cameras: [...cameras] };
  }
  let key;
  try {
    key = await mega.getGuestStationConnectionKey(target.stationSerial, target.category);
  } catch (error) {
    const response = error instanceof Error ? /^\/app\/devicerelation\/get_dsk_keys failed: (-?\d{1,6})(?:\s|$)/.exec(error.message) : null;
    return { key: "request_failed", vendorCode: response ? Number(response[1]) : undefined };
  }
  if (saved?.signal.aborted) return { key: "cancelled" };
  if (!key) return { key: "not_issued" };
  // The connection key is an invitation to connect, not permission to read the archive.
  // Require an explicit membership for this account on the independently returned station.
  const user = target.memberUserId;
  if (target.memberType !== 0 || !mega.isAuthenticatedMember(user)) {
    return { key: "issued", catalog: "station_membership_unverified" };
  }
  const selector = target.cipherSelector;
  if (!selector || !/^[A-Za-z0-9_-]{1,128}$/.test(selector)) {
    return { key: "issued", catalog: "cipher_selector_missing" };
  }
  // The membership check above stays on the Guest id. Only a saved download may name a different account label,
  // and an invalid label falls back to the Guest id.
  const account = saved && typeof target.accountLabel === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(target.accountLabel)
    ? target.accountLabel : user;
  let cipherLookup: "not_requested" | "received" | "missing" | "rejected" = "not_requested";
  let cipherCode: number | undefined;

  const session = new P2PClientProtocol({
    station_sn: target.stationSerial,
    device_type: DeviceType.HB3,
    p2p_did: target.p2pDid,
    app_conn: target.cloudRoute,
    devices: [],
    member: { admin_user_id: account },
  }, {
    isConnected: () => false,
    request: async () => { throw new Error("Cloud requests must use the isolated Guest client"); },
    updateUserPassword: async () => false,
    getCipher: async (id, requested, station, kind) => {
      if (requested !== account || station !== target.stationSerial || !mega.isAuthenticatedMember(user)) {
        return { cipher_id: id, user_id: "", private_key: "" };
      }
      // The station's inventory supplies the lookup selector. The cloud
      // session and catalog command both remain bound to the signed-in Guest.
      try {
        const cipher = (await mega.getSecurityCiphers([id], selector, station, kind, "station_sn"))[id];
        if (cipher && (kind === "ecc" ? cipher.ecc_private_key : cipher.private_key)) {
          cipherLookup = "received";
          return cipher;
        }
        cipherLookup = "missing";
      } catch (error) {
        cipherLookup = "rejected";
        const match = error instanceof Error ? /^Native security cipher request failed: (-?\d{1,6})$/.exec(error.message) : null;
        cipherCode = match ? Number(match[1]) : undefined;
      }
      return { cipher_id: id, user_id: user, private_key: "" };
    },
  }, undefined, 0, "", false, {
    ...key, camera: target.cameraSerial, dateScope,
    ...(saved ? { savedRecording: { channel: target.channel, path: saved.path } } : {}),
  });

  try {
    if (saved?.signal.aborted) return { key: "cancelled" };
    if (!session.getGuestCatalogConnectionProgress().cloudRouteCount) {
      return { key: "issued", catalog: "no_cloud_route" };
    }
    await session.connect();
    const poll = () => new Promise<void>(resolve => setTimeout(resolve, 200));
    const peerDeadline = Date.now() + P2P_CONNECTION_TIMEOUT_MS;
    while (!saved?.signal.aborted && !session.isConnected() && session.isConnecting() && Date.now() < peerDeadline) {
      await poll();
    }
    if (!session.isConnected()) {
      return { key: "issued", catalog: "peer_connection_failed", progress: session.getGuestCatalogConnectionProgress() };
    }
    const gatewayDeadline = Date.now() + 15_000;
    while (!saved?.signal.aborted && !session.hasAuthenticatedGuestCatalogSession() && session.isConnected() && Date.now() < gatewayDeadline) {
      await poll();
    }
    if (!session.hasAuthenticatedGuestCatalogSession() || !mega.isAuthenticatedMember(user)) {
      return {
        key: "issued", catalog: session.isConnected() ? "station_authentication_unverified" : "peer_closed",
        progress: { ...session.getGuestCatalogConnectionProgress(), cipherLookup, cipherCode },
      };
    }
    if (saved) return { key: "issued", saved: await observeGuestDownload(session, target.channel, account, saved) };
    const result = dateScope
      ? await readGuestS380DateCatalog(session, target, user, dateScope)
      : await readGuestS380Catalog(session, target, user);
    return { key: "issued", ...result };
  } finally {
    await session.dispose();
  }
}

/** Observe one transfer. Only a completed, acknowledged transfer can yield media. */
function observeGuestDownload(session: P2PClientProtocol, channel: number, user: string,
                              saved: GuestSavedTransfer): Promise<SavedDownloadObservation> {
  return new Promise(resolve => {
    const request: CustomData = {};
    let videoBytes = 0;
    let commandCode: number | undefined;
    let endMarker = false;
    let streamDrained = false;
    let video: Readable | undefined;
    let audio: Readable | undefined;
    let metadata: StreamMetadata | undefined;
    let audioDrained = !saved.onMedia;
    let audioBytes = 0;
    const videoChunks: Buffer[] = [];
    const audioChunks: Buffer[] = [];
    let done = false;

    const finish = (outcome: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      saved.signal.removeEventListener("abort", cancelled);
      session.off("command", command);
      session.off("close", closed);
      session.off("download started", started);
      session.off("guest saved download end", ended);
      video?.off("data", count);
      video?.off("end", drained);
      video?.off("error", streamFailed);
      audio?.off("data", countAudio);
      audio?.off("end", drainedAudio);
      audio?.off("error", streamFailed);
      if (outcome === "media_and_end_marker" && saved.onMedia && metadata) {
        saved.onMedia({ video: Buffer.concat(videoChunks), audio: Buffer.concat(audioChunks), metadata });
      }
      resolve({ outcome, commandCode, videoBytes, endMarker });
    };
    const finishIfComplete = () => {
      if (commandCode === 0 && streamDrained && audioDrained && endMarker && videoBytes > 0) {
        finish("media_and_end_marker");
      }
    };
    const unresolved = (fallback: string) => {
      if (streamDrained && endMarker && videoBytes > 0 && commandCode === undefined) {
        finish("acknowledgment_missing");
      } else if (streamDrained) {
        finish("incomplete_media");
      } else {
        finish(fallback);
      }
    };
    const cancelled = () => finish("cancelled");
    const closed = () => unresolved("peer_closed");
    const ended = () => {
      endMarker = true;
      finishIfComplete();
    };
    const drained = () => {
      streamDrained = true;
      finishIfComplete();
    };
    const drainedAudio = () => {
      audioDrained = true;
      finishIfComplete();
    };
    const streamFailed = () => finish("incomplete_media");
    const count = (chunk: Buffer) => {
      videoBytes += chunk.length;
      if (videoBytes + audioBytes > MAX_GUEST_MEDIA_BYTES) finish("media_limit");
      else if (saved.onMedia) videoChunks.push(chunk);
    };
    const countAudio = (chunk: Buffer) => {
      audioBytes += chunk.length;
      if (videoBytes + audioBytes > MAX_GUEST_MEDIA_BYTES) finish("media_limit");
      else audioChunks.push(chunk);
    };
    const started = (sourceChannel: number, streamMetadata: StreamMetadata, videoStream: Readable, audioStream: Readable) => {
      if (sourceChannel !== channel || video) return finish("unexpected_stream");
      video = videoStream;
      metadata = streamMetadata;
      audio = audioStream;
      video.on("data", count).once("end", drained).once("error", streamFailed);
      audio.once("error", streamFailed);
      if (saved.onMedia) audio.on("data", countAudio).once("end", drainedAudio);
      else audio.resume();
    };
    const command = (result: CommandResult) => {
      if (result.customData !== request || result.channel !== channel ||
          result.command_type !== CommandType.CMD_DOWNLOAD_VIDEO || !Number.isSafeInteger(result.return_code)) return;
      commandCode = result.return_code;
      if (commandCode !== 0) finish("command_rejected");
      else finishIfComplete();
    };
    const timer = setTimeout(() => unresolved("timeout"), 60_000);
    if (saved.signal.aborted) return cancelled();
    saved.signal.addEventListener("abort", cancelled, { once: true });
    session.on("command", command);
    session.on("close", closed);
    session.on("download started", started);
    session.on("guest saved download end", ended);
    try {
      session.sendCommandWithString({
        commandType: CommandType.CMD_DOWNLOAD_VIDEO, channel, strValue: saved.path, strValueSub: user,
      }, request);
    } catch {
      finish("command_not_sent");
    }
  });
}

interface CatalogResult {
  catalog: string;
  closeReason?: P2PCloseReason;
  catalogCommandCode?: number;
}

function readGuestS380Catalog(session: P2PClientProtocol, target: GuestS380CatalogTarget, user: string): Promise<CatalogResult> {
  const transaction = String(Date.now());
  const now = Date.now();
  const day = (time: number) => new Date(time).toISOString().slice(0, 10).replace(/-/g, "");
  const request: CustomData = {};
  let commandCode: number | undefined;
  return new Promise(resolve => {
    const finish = (catalog: string, closeReason?: P2PCloseReason) => {
      clearTimeout(timer);
      session.off("database query local", receive);
      session.off("close", closed);
      session.off("command", command);
      resolve({ catalog, closeReason, catalogCommandCode: commandCode });
    };
    const closed = (reason?: P2PCloseReason) => finish("station_closed", reason);
    const command = (result: CommandResult) => {
      if (result.customData !== request || result.command_type !== CommandType.CMD_DATABASE ||
          result.channel !== S380_GUEST_CATALOG_CHANNEL || !Number.isSafeInteger(result.return_code)) return;
      commandCode = result.return_code;
      if (commandCode !== 0) finish("command_failed");
    };
    const receive = (code: DatabaseReturnCode, rows: DatabaseQueryLocal[], echoed?: string) => {
      if (echoed !== transaction) return;
      if (code !== DatabaseReturnCode.SUCCESSFUL) return finish("read_rejected");
      if (rows.length > 20 || rows.some(row => row.device_sn !== target.cameraSerial || row.station_sn !== target.stationSerial)) {
        return finish("response_scope_mismatch");
      }
      const finalized = rows.some(({ history }) => history?.write_status === 1 && history.frame_num > 0 &&
        typeof history.storage_path === "string" && history.storage_path.startsWith("/") &&
        homeBase3RecordingPath(target.channel, history.storage_path) !== undefined);
      finish(finalized ? "finalized_record_found" : rows.length ? "no_finalized_record" : "empty");
    };
    const timer = setTimeout(() => finish("read_timeout"), 18_000);
    session.on("database query local", receive);
    session.once("close", closed);
    session.on("command", command);
    try {
      // Use the camera-filtered request. The ordinary S380 newest-page request
      // drops the device filter, so it cannot be a fallback here.
      session.sendCommandWithStringPayload({
        commandType: CommandType.CMD_SET_PAYLOAD,
        channel: S380_GUEST_CATALOG_CHANNEL,
        value: JSON.stringify({
          account_id: user, cmd: CommandType.CMD_DATABASE, mChannel: S380_GUEST_CATALOG_CHANNEL, mValue3: 0,
          payload: {
            cmd: CommandType.CMD_DATABASE_QUERY_LOCAL,
            table: "history_record_info",
            transaction,
            payload: {
              count: 20, device_info: [{ device_sn: target.cameraSerial }],
              start_date: day(now - 86_400_000), end_date: day(now + 86_400_000),
              start_time: `${day(now - 86_400_000)}000000`,
              storage_cloud: FilterStorageType.LOCAL, event_type: 0, detection_type: 0,
              ai_type: 0, flag: 0, res_unzip: 1,
            },
          },
        }),
      }, request);
    } catch {
      finish("request_failed");
    }
  });
}

function calendarDate(day: string): number {
  if (!/^\d{8}$/.test(day)) return NaN;
  const time = Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10).replace(/-/g, "") === day
    ? time : NaN;
}

function readGuestS380DateCatalog(session: P2PClientProtocol, target: GuestS380CatalogTarget, user: string,
                                  scope: GuestS380DateScope): Promise<CatalogResult> {
  const transaction = String(Date.now());
  const request: CustomData = {};
  const channel = S380_GUEST_DATE_CHANNEL;
  let catalogCommandCode: number | undefined;
  return new Promise(resolve => {
    const finish = (catalog: string, closeReason?: P2PCloseReason) => {
      clearTimeout(timer);
      session.off("database query by date", receive);
      session.off("close", closed);
      session.off("command", command);
      resolve({ catalog, closeReason, catalogCommandCode });
    };
    const closed = (reason?: P2PCloseReason) => finish("station_closed", reason);
    const command = (result: CommandResult) => {
      if (result.customData !== request || result.command_type !== CommandType.CMD_DATABASE ||
          result.channel !== channel || !Number.isSafeInteger(result.return_code)) return;
      catalogCommandCode = result.return_code;
      if (catalogCommandCode !== 0) finish("command_failed");
    };
    const receive = (code: DatabaseReturnCode, rows: DatabaseQueryByDate[], echoed?: string) => {
      if (echoed !== transaction) return;
      if (code !== DatabaseReturnCode.SUCCESSFUL) return finish("read_rejected");
      if (rows.length > 100 || rows.some(row => !scope.cameras.includes(row.device_sn) ||
          row.station_sn !== target.stationSerial)) return finish("response_scope_mismatch");
      const events = rows.filter(row => row.device_sn === target.cameraSerial &&
        row.start_time.getTime() < scope.targetMinute + 60_000 &&
        row.end_time.getTime() > scope.targetMinute && row.end_time > row.start_time &&
        Number.isSafeInteger(row.frame_num) && row.frame_num > 0 &&
        Number.isSafeInteger(row.folder_size) && row.folder_size > 0 &&
        typeof row.storage_path === "string" && row.storage_path.startsWith("/") && homeBase3RecordingPath(target.channel, row.storage_path));
      if (events.length > 1) return finish("ambiguous_target");
      if (!events.length) return finish(rows.length === 100 ? "page_limit" : "target_not_found");
      const { storage_path, thumb_path } = events[0];
      finish(thumb_path === storage_path.slice(0, storage_path.lastIndexOf("/") + 1) + "snapshort.jpg"
        ? "target_clip_and_thumbnail_found" : "target_clip_found");
    };
    const timer = setTimeout(() => finish("read_timeout"), 18_000);
    session.on("database query by date", receive);
    session.once("close", closed);
    session.on("command", command);
    try {
      session.sendCommandWithStringPayload({
        commandType: CommandType.CMD_SET_PAYLOAD, channel,
        value: JSON.stringify({
          account_id: user, cmd: CommandType.CMD_DATABASE, mChannel: channel, mValue3: 0,
          payload: {
            cmd: CommandType.CMD_DATABASE_QUERY_BY_DATE, table: "history_record_info", transaction,
            payload: {
              count: 100, device_info: scope.cameras.map(device_sn => ({ device_sn })),
              start_date: scope.startDate, end_date: scope.endDate, start_time: scope.startDate + "000000",
              storage_cloud: FilterStorageType.LOCAL, event_type: 0, detection_type: 0,
              ai_type: 0, flag: 0, res_unzip: 1,
            },
          },
        }),
      }, request);
    } catch {
      finish("request_failed");
    }
  });
}
