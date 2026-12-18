import { once } from "node:events";
import { P2PDataType, stationCloudAddresses } from "./codec.js";
import { CommandType } from "./commands.js";
import { P2PSession } from "./p2p-session.js";
import {
  decodeRecording,
  receiveRecording,
  recordingKeyframeKey,
  STANDALONE_RECORDING_CAMERAS,
  userDataRecordingPath,
} from "./recording-download.js";

interface S100Peer {
  serial: string;
  parentSerial: string;
  p2pDid: string;
  appConnection: string;
  localAddress?: string;
  dskKey: string;
  signedInUserId: string;
  ownerId: string;
  resolveCipherKey(id: number, version: number): Promise<string | undefined>;
}

interface S100Recording {
  path: string;
  start: string;
  end: string;
  durationMs: number;
}

function wallClockMs(stamp: string): number {
  if (!/^\d{14}$/.test(stamp)) return NaN;
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12)}`;
  // Treat the camera's wall-clock values as labels. Only use their difference here.
  const milliseconds = Date.parse(iso + "Z");
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().startsWith(iso) ? milliseconds : NaN;
}

export function selectS100Recording(tables: unknown[], serial: string, path: string): S100Recording {
  if (!Array.isArray(tables)) throw new Error("Invalid S100 recording catalog");
  const groups = tables.filter(
    (table): table is { table_name: string; payload: unknown[] } =>
      !!table &&
      typeof table === "object" &&
      (table as { table_name?: unknown }).table_name === "history_record_info" &&
      Array.isArray((table as { payload?: unknown }).payload),
  );
  const rows = groups
    .flatMap(({ payload }) => payload)
    .filter(
      (row): row is Record<string, unknown> =>
        !!row && typeof row === "object" && (row as Record<string, unknown>).storage_path === path,
    );
  const row = rows.length === 1 ? rows[0] : undefined;
  const start = row?.start_time;
  const end = row?.end_time;
  if (
    row?.device_sn !== serial ||
    (row.station_sn !== undefined && row.station_sn !== serial) ||
    row.cipher_id !== 0 ||
    typeof start !== "string" ||
    typeof end !== "string"
  ) {
    throw new Error("No unique S100 recording for the selected camera");
  }
  const durationMs = wallClockMs(end) - wallClockMs(start);
  if (!(durationMs > 0 && durationMs <= 120_000)) throw new Error("Invalid S100 recording interval");
  return { path, start, end, durationMs };
}

export function validateS100Media(clip: ReturnType<typeof decodeRecording>, expectedDurationMs: number): void {
  // Archive timestamps are only second-precision. The duration check can reject a
  // material shortfall, while the separate inter-picture gap catches interior gaps.
  if (
    clip.codec !== "h264" ||
    !clip.video.length ||
    clip.video.length > 8 * 1024 * 1024 ||
    clip.frames < 2 ||
    clip.missingFrames !== 0 ||
    !Number.isFinite(clip.fps) ||
    clip.fps < 1 ||
    clip.fps > 60 ||
    clip.maxPictureGapMs === undefined ||
    !Number.isFinite(clip.maxPictureGapMs) ||
    clip.maxPictureGapMs < 1 ||
    clip.maxPictureGapMs > 120 ||
    !Number.isFinite(clip.durationMs) ||
    Math.abs(clip.durationMs - expectedDurationMs) > 1000
  ) {
    throw new Error("S100 recording failed timing or media validation");
  }
}

/** Open just this owner's standalone camera and read one previously selected archive path. */
export async function readS100Recording(
  peer: S100Peer,
  selection: { day: string; path: string },
  callerSignal?: AbortSignal,
) {
  const { serial, parentSerial, p2pDid, appConnection, dskKey, signedInUserId, ownerId } = peer;
  const { day, path } = selection;
  const name = /^\/user_data\/Camera00\/(\d{14})\.dat$/.exec(path)?.[1];
  if (
    !/^T84A1[A-Z0-9]{8,15}$/.test(serial) ||
    serial !== parentSerial ||
    !signedInUserId ||
    signedInUserId !== ownerId ||
    !p2pDid ||
    !dskKey ||
    !name ||
    userDataRecordingPath(0, name, path) !== path ||
    !Number.isFinite(wallClockMs(day + "000000")) ||
    !name.startsWith(day)
  ) {
    throw new Error("Invalid standalone S100 recording request");
  }
  const windowEnd = new Date(wallClockMs(day + "000000") + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const signal = AbortSignal.any([AbortSignal.timeout(85_000), ...(callerSignal ? [callerSignal] : [])]);
  signal.throwIfAborted();
  const station = STANDALONE_RECORDING_CAMERAS.get("T84A1")!;
  const session = new P2PSession({
    stationSn: serial,
    p2pDid,
    dskKey,
    noBroadcast: true,
    cloudAddresses: stationCloudAddresses({ app_conn: appConnection }),
    localAddress: peer.localAddress,
    userId: signedInUserId,
    resolveCipherKey: peer.resolveCipherKey,
  });
  // Do not surface transport errors containing private session details.
  session.on("error", () => undefined);
  session.on("data", (frame) => {
    if (frame.commandId === CommandType.CMD_GET_DEVICE_PING && frame.dataType === P2PDataType.CONTROL) {
      session.sendBytes(Buffer.alloc(136), 0, CommandType.CMD_GET_DEVICE_PING);
    }
  });
  const close = () => {
    void session.close().catch(() => undefined);
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    const connected = once(session, "connect", { signal });
    await Promise.all([connected, session.connect()]);
    signal.throwIfAborted();
    const tables = await session.queryRecordPage({
      accountId: signedInUserId,
      startDate: day,
      endDate: windowEnd,
      count: 50,
    });
    signal.throwIfAborted();
    const record = selectS100Recording(tables, serial, path);
    const transfer = receiveRecording(session, {
      path: record.path,
      accountId: signedInUserId,
      channel: 0,
      finishChannel: station.finishChannel,
      missingCode: station.missingCode,
      timeoutMs: 60_000,
      signal,
    });
    const frames = await transfer.frames;
    const key = recordingKeyframeKey(await transfer.reply, serial, p2pDid);
    if (!key) throw new Error("S100 recording reply carried no key");
    const clip = decodeRecording(frames, station, undefined, key);
    validateS100Media(clip, record.durationMs);
    return { clip, record };
  } catch {
    throw new Error("Could not retrieve and validate the selected S100 recording");
  } finally {
    signal.removeEventListener("abort", close);
    await session.close();
  }
}
