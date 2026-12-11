import { P2PClientProtocol, P2P_CONNECTION_TIMEOUT_MS, S380_GUEST_CATALOG_CHANNEL, S380_GUEST_DATE_CHANNEL } from "../p2p/session";
import type { DatabaseQueryByDate, DatabaseQueryLocal, P2PCloseReason } from "../p2p/interfaces";
import type { CommandResult, CustomData } from "../p2p/models";
import { homeBase3RecordingPath } from "../p2p/recording";
import { CommandType, DatabaseReturnCode, FilterStorageType } from "../p2p/types";
import type { MegaHTTPApi } from "./megaApi";
import { DeviceType } from "./types";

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
}

export async function probeGuestS380Catalog(mega: MegaHTTPApi, target: GuestS380CatalogTarget,
                                            dateScope?: GuestS380DateScope): Promise<CatalogProbeResult> {
  if (!/^[A-Z0-9]{8,32}$/.test(target.cameraSerial) || target.cameraSerial === target.stationSerial ||
      !Number.isInteger(target.channel) || target.channel < 0 || target.channel > 99) return { key: "invalid_camera_scope" };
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
  let cipherLookup: "not_requested" | "received" | "missing" | "rejected" = "not_requested";
  let cipherCode: number | undefined;

  const session = new P2PClientProtocol({
    station_sn: target.stationSerial,
    device_type: DeviceType.HB3,
    p2p_did: target.p2pDid,
    app_conn: target.cloudRoute,
    devices: [],
    member: { admin_user_id: user },
  }, {
    isConnected: () => false,
    request: async () => { throw new Error("Cloud requests must use the isolated Guest client"); },
    updateUserPassword: async () => false,
    getCipher: async (id, account, station, kind) => {
      if (account !== user || station !== target.stationSerial || !mega.isAuthenticatedMember(user)) {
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
  }, undefined, 0, "", false, { ...key, camera: target.cameraSerial, dateScope });

  try {
    if (!session.getGuestCatalogConnectionProgress().cloudRouteCount) {
      return { key: "issued", catalog: "no_cloud_route" };
    }
    await session.connect();
    const poll = () => new Promise<void>(resolve => setTimeout(resolve, 200));
    const peerDeadline = Date.now() + P2P_CONNECTION_TIMEOUT_MS;
    while (!session.isConnected() && session.isConnecting() && Date.now() < peerDeadline) {
      await poll();
    }
    if (!session.isConnected()) {
      return { key: "issued", catalog: "peer_connection_failed", progress: session.getGuestCatalogConnectionProgress() };
    }
    const gatewayDeadline = Date.now() + 15_000;
    while (!session.hasAuthenticatedGuestCatalogSession() && session.isConnected() && Date.now() < gatewayDeadline) {
      await poll();
    }
    if (!session.hasAuthenticatedGuestCatalogSession() || !mega.isAuthenticatedMember(user)) {
      return {
        key: "issued", catalog: session.isConnected() ? "station_authentication_unverified" : "peer_closed",
        progress: { ...session.getGuestCatalogConnectionProgress(), cipherLookup, cipherCode },
      };
    }
    const result = dateScope
      ? await readGuestS380DateCatalog(session, target, user, dateScope)
      : await readGuestS380Catalog(session, target, user);
    return { key: "issued", ...result };
  } finally {
    await session.dispose();
  }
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
