import { execFile } from "node:child_process";
import { createRequire } from "node:module";

export interface StoredCameraClip {
  storagePath: string;
  startTime: string;
  endTime: string | null;
}

interface RecordingSession {
  output: NodeJS.ReadableStream;
  start(): Promise<void>;
  listStoredRecordings(day: string, signal: AbortSignal): Promise<readonly StoredCameraClip[]>;
  downloadStoredRecording(record: StoredCameraClip, signal: AbortSignal): Promise<Buffer>;
  close(): void;
  waitUntilClosed(): Promise<void>;
}

export interface RecordingPeer {
  stationSerial: string;
  p2pDid: string;
  appConnection: string;
  localAddress?: string;
  dskKey: string;
  accountId: string;
  resolveCipherKey(id: number): Promise<string | undefined>;
}

export function standaloneRecordingRoute(model: string, serial: string, devices: string[]): boolean {
  return model === "T8171" && devices.length === 1 && devices[0] === serial;
}

export function standaloneRecordingFailure(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  if (error.name === "PpcsLookupTimeoutError" || error.message === "PPCS camera lookup timed out") return "peer_lookup";
  if (error.message.startsWith("Key negotiation unavailable:") || error.message.includes("level-two control key")) {
    return "control_key";
  }
  if (error.message === "Standalone recording peer is not ready") return "peer_inventory";
  if (error.message === "Standalone recording connection key is unavailable") return "connection_key";
  if (error.message.startsWith("Camera recording history")) return "index_reply";
  if (error.message.includes("Camera recording") && /time.?out|timed out/i.test(error.message)) return "index_timeout";
  if (error instanceof SyntaxError) return "invalid_date_or_reply";
  if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return "reader_module";
  return "other";
}

export async function withStandaloneRecording<T>(
  peer: RecordingPeer,
  read: (session: RecordingSession, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const filename = process.env.BAIAMONTE_STANDALONE_RECORDING_MODULE;
  if (!filename) throw new Error("Standalone recording reader is unavailable");
  const { FirstPartyPpcsSession } = createRequire(__filename)(filename) as {
    FirstPartyPpcsSession: new (options: RecordingPeer & Record<string, unknown>) => RecordingSession;
  };
  const session = new FirstPartyPpcsSession({
    ...peer, channel: 0, cameraModel: "T8171", cameraDeviceType: 88,
    stationModel: "T8171", stationDeviceType: 88, recordingCameraSerial: peer.stationSerial,
    homeBaseAttached: false, purpose: "control", maxSeconds: 95,
  });
  const signal = AbortSignal.timeout(90_000);
  const close = () => session.close();
  signal.addEventListener("abort", close, { once: true });
  session.output.resume();
  try {
    await session.start();
    signal.throwIfAborted();
    return await read(session, signal);
  } finally {
    signal.removeEventListener("abort", close);
    session.close();
    await session.waitUntilClosed();
  }
}

const MAX_BYTES = 8 * 1024 * 1024;

function runMedia(command: string, parameters: string[], clip: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, parameters, { encoding: "buffer", maxBuffer: MAX_BYTES, timeout: 12_000 },
      (error, stdout) => error ? reject(new Error("Standalone recording media conversion failed")) : resolve(stdout));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(clip);
  });
}

/** Adapt the upstream verified MP4 to the existing saved-video stream contract. */
export async function standaloneVideoFrames(clip: Buffer) {
  if (clip.length < 16 || clip.length > MAX_BYTES || clip.toString("ascii", 4, 8) !== "ftyp") {
    throw new Error("Standalone recording is outside the media bounds");
  }
  const probe = await runMedia("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=codec_name,width,height,avg_frame_rate:format=duration", "-of", "json", "pipe:0"], clip);
  const parsed = JSON.parse(probe.toString("utf8"));
  const stream = parsed.streams?.[0];
  const codec = stream?.codec_name;
  const [numerator, denominator] = String(stream?.avg_frame_rate).split("/").map(Number);
  const fps = numerator / denominator;
  const width = Number(stream?.width), height = Number(stream?.height);
  const duration = Number(parsed.format?.duration);
  if (!["h264", "hevc"].includes(codec) || !(fps >= 1 && fps <= 60)
      || !(width > 0 && height > 0 && width * height <= 4096 * 2160)
      || !(duration > 0 && duration <= 120)) throw new Error("Invalid standalone recording metadata");
  const bytes = await runMedia("ffmpeg", ["-nostdin", "-v", "error", "-i", "pipe:0", "-map", "0:v:0",
    "-c", "copy", "-bsf:v", codec + "_mp4toannexb", "-f", codec, "pipe:1"], clip);
  if (!bytes.length) throw new Error("Empty standalone recording");
  return { bytes, codec, fps, width, height };
}

export interface S100RecordingPeer extends Omit<RecordingPeer, "resolveCipherKey"> {
  signedInUserId: string;
  resolveCipherKey(id: number, version: number): Promise<string | undefined>;
}

export async function readStandaloneS100(peer: S100RecordingPeer, path: string, signal: AbortSignal) {
  const match = /^\/user_data\/Camera00\/(\d{8})\d{6}\.dat$/.exec(path);
  if (!match) throw new Error("Invalid standalone S100 recording path");
  const filename = process.env.BAIAMONTE_S100_RECORDING_MODULE;
  if (!filename) throw new Error("Standalone S100 recording module is unavailable");
  const { readS100Recording } = createRequire(__filename)(filename) as {
    readS100Recording(
      peer: Omit<S100RecordingPeer, "stationSerial" | "accountId"> & { serial: string; parentSerial: string; ownerId: string },
      selection: { day: string; path: string },
      signal: AbortSignal,
    ): Promise<{ clip: { video: Buffer; codec: string; frames: number; fps: number } }>;
  };
  const { stationSerial, accountId, ...session } = peer;
  const { clip } = await readS100Recording(
    { ...session, serial: stationSerial, parentSerial: stationSerial, ownerId: accountId },
    { path, day: match[1] },
    signal,
  );
  signal.throwIfAborted();
  if (clip.codec !== "h264" || !Buffer.isBuffer(clip.video) || !clip.video.length || clip.video.length > MAX_BYTES ||
      !Number.isInteger(clip.frames) || clip.frames < 2 || clip.frames > 3600 || !(clip.fps >= 1 && clip.fps <= 60)) {
    throw new Error("Invalid standalone S100 recording media");
  }
  const decoded = await runMedia("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-f", "h264",
    "-i", "pipe:0", "-map", "0:v:0", "-f", "framehash", "pipe:1"], clip.video);
  const report = decoded.toString("ascii");
  const [, w, h] = /^#dimensions 0: (\d+)x(\d+)$/m.exec(report) ?? [];
  const width = Number(w), height = Number(h);
  const decodedFrames = report.match(/^0,.*$/gm)?.length ?? 0;
  if (!(width > 0 && height > 0 && width <= 4096 && height <= 2160) || decodedFrames !== clip.frames) {
    throw new Error("Invalid standalone S100 decoded picture count or dimensions");
  }
  signal.throwIfAborted();
  return { bytes: clip.video, fps: clip.fps, width, height };
}
