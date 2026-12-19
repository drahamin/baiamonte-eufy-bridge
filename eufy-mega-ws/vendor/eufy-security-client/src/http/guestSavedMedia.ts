import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { AudioCodec, VideoCodec } from "../p2p/types";
import type { StreamMetadata } from "../p2p/interfaces";
import { pictureWithCaptureEvidence, snapshotCaptureTime } from "./snapshotMetadata";
import type { Picture } from "./interfaces";

export const MAX_GUEST_MEDIA_BYTES = 48 * 1024 * 1024;
const MAX_JPEG_BYTES = 10 * 1024 * 1024;
const MAX_MP4_BYTES = 52 * 1024 * 1024;
const MAX_CLIP_SECONDS = 120;
const MAX_ARCHIVED_EVENTS = 8;

export interface CompletedGuestMedia {
  video: Buffer;
  audio: Buffer;
  metadata: StreamMetadata;
}

export type GuestSavedPicture = Picture & { savedClipId: string; savedClips: ArchivedEvent[] };

interface ArchivedEvent {
  id: string;
  eventTime: number;
}

function mediaId(...parts: (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function readBounded(file: string, maximum: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maximum) throw new Error("Invalid archived media");
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size) throw new Error("Invalid archived media length");
    return bytes.subarray(0, total);
  } finally {
    await handle.close();
  }
}

async function readArchive(file: string): Promise<ArchivedEvent[]> {
  try {
    const events: unknown = JSON.parse((await readBounded(file, 2048)).toString("ascii"));
    if (!Array.isArray(events) || events.length > MAX_ARCHIVED_EVENTS) throw new Error("Invalid archived events");
    const archive: ArchivedEvent[] = [];
    for (const event of events) {
      if (!event || typeof event.id !== "string" || !/^[a-f0-9]{64}$/.test(event.id) ||
          !Number.isSafeInteger(event.eventTime) || !snapshotCaptureTime(event.eventTime) ||
          (archive.length && archive[archive.length - 1].eventTime <= event.eventTime) ||
          archive.some(previous => previous.id === event.id)) {
        throw new Error("Invalid archived event");
      }
      archive.push({ id: event.id, eventTime: event.eventTime });
    }
    return archive;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function runMedia(program: string, args: string[], signal: AbortSignal): Promise<string> {
  // Both inputs and outputs are private local files with explicit input formats.
  return new Promise((resolve, reject) => {
    execFile(program, args, { signal, timeout: 25_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error("Guest media validation failed"));
      else resolve(stdout);
    });
  });
}

function archivePicture(bytes: Buffer, archive: ArchivedEvent[]): GuestSavedPicture {
  const [event] = archive;
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
    throw new Error("Invalid archived snapshot");
  }
  const picture: Picture = { data: bytes, type: { ext: "jpg", mime: "image/jpeg" } };
  return {
    ...pictureWithCaptureEvidence(picture, snapshotCaptureTime(event.eventTime), "homebase_event"),
    savedClipId: event.id, savedClips: archive,
  };
}

function latestFile(root: string, binding: string, camera: string): string {
  return path.join(root, `latest-${mediaId(binding, camera)}.json`);
}

export async function isNewGuestSavedEvent(root: string, binding: string, camera: string, eventTime: number): Promise<boolean> {
  const [event] = await readArchive(latestFile(root, binding, camera));
  return !event || event.eventTime < eventTime;
}

export async function readGuestSavedPicture(root: string, binding: string, camera: string): Promise<GuestSavedPicture | undefined> {
  const archive = await readArchive(latestFile(root, binding, camera));
  const [event] = archive;
  if (!event) return undefined;
  const jpeg = await readBounded(path.join(root, `${event.id}.jpg`), MAX_JPEG_BYTES);
  return archivePicture(jpeg, archive);
}

/** Publish only a correlated, authorized, complete transfer supplied by the caller. */
export async function archiveGuestSavedMedia(
  root: string, binding: string, camera: string, station: string, channel: number, eventTime: number,
  media: CompletedGuestMedia, signal: AbortSignal,
): Promise<GuestSavedPicture | undefined> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(eventTime) || !snapshotCaptureTime(eventTime) ||
      media.video.length < 1 || media.video.length + media.audio.length > MAX_GUEST_MEDIA_BYTES) {
    throw new Error("Guest recording is outside the media bounds");
  }
  const metadata = media.metadata;
  const format = metadata.videoCodec === VideoCodec.H264 ? "h264" : metadata.videoCodec === VideoCodec.H265 ? "hevc" : undefined;
  const fps = metadata.videoFPS;
  if (!format || !Number.isFinite(fps) || fps < 1 || fps > 60 ||
      (media.audio.length && ![AudioCodec.AAC, AudioCodec.AAC_LC, AudioCodec.AAC_ELD].includes(metadata.audioCodec))) {
    throw new Error("Unsupported Guest recording tracks");
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  const pointer = latestFile(root, binding, camera);
  const previous = await readArchive(pointer);
  if (previous.length && previous[0].eventTime >= eventTime) return undefined;
  const event = { id: mediaId(binding, camera, station, channel, eventTime), eventTime };
  const archive = [event, ...previous.slice(0, MAX_ARCHIVED_EVENTS - 1)];
  const stage = await mkdtemp(path.join(root, ".pending-"));
  const video = path.join(stage, "video");
  const audio = path.join(stage, "audio");
  const clip = path.join(stage, "clip.mp4");
  const snapshot = path.join(stage, "snapshot.jpg");
  const manifest = path.join(stage, "latest.json");
  const finalClip = path.join(root, `${event.id}.mp4`);
  const finalSnapshot = path.join(root, `${event.id}.jpg`);
  let published = false;
  try {
    await writeFile(video, media.video, { mode: 0o600 });
    const args = ["-nostdin", "-v", "error", "-xerror", "-f", format, "-r", String(fps), "-i", video];
    if (media.audio.length) {
      await writeFile(audio, media.audio, { mode: 0o600 });
      args.push("-f", "aac", "-i", audio, "-map", "0:v:0", "-map", "1:a:0");
    } else {
      args.push("-map", "0:v:0");
    }
    args.push("-c", "copy", "-movflags", "+faststart", ...(format === "hevc" ? ["-tag:v", "hvc1"] : []), clip);
    await runMedia("ffmpeg", args, signal);
    const clipSize = (await stat(clip)).size;
    if (clipSize < 16 || clipSize > MAX_MP4_BYTES) throw new Error("Invalid remuxed Guest recording size");
    const decodeArgs = ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-i", clip,
      "-map", "0:v:0", "-f", "framehash", "pipe:1"];
    if (media.audio.length) decodeArgs.push("-map", "0:a:0", "-f", "null", "-");
    const report = await runMedia("ffmpeg", decodeArgs, signal);
    const [, width, height] = /^#dimensions 0: (\d+)x(\d+)$/m.exec(report) ?? [];
    const [, numerator, denominator] = /^#tb 0: (\d+)\/(\d+)$/m.exec(report) ?? [];
    const timebase = Number(numerator) / Number(denominator);
    const frames = [...report.matchAll(/^0,\s*-?\d+,\s*(-?\d+),\s*(\d+),/gm)];
    const end = frames.at(-1);
    const duration = end ? (Number(end[1]) + Number(end[2]) - Number(frames[0][1])) * timebase : 0;
    if (!(Number(width) >= 16 && Number(width) <= 4096 && Number(height) >= 16 && Number(height) <= 2160) ||
        frames.length < 2 || frames.length > MAX_CLIP_SECONDS * 60 ||
        !Number.isFinite(duration) || duration <= 0 || duration > MAX_CLIP_SECONDS) {
      throw new Error("Invalid remuxed Guest recording");
    }
    await runMedia("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", clip, "-map", "0:v:0",
      "-frames:v", "1", "-q:v", "2", snapshot], signal);
    const picture = archivePicture(await readBounded(snapshot, MAX_JPEG_BYTES), archive);
    await Promise.all([chmod(clip, 0o600), chmod(snapshot, 0o600)]);
    await writeFile(manifest, JSON.stringify(archive), { mode: 0o600 });
    signal.throwIfAborted();
    await rename(clip, finalClip);
    await rename(snapshot, finalSnapshot);
    signal.throwIfAborted();
    await rename(manifest, pointer);
    published = true;
    await Promise.allSettled(previous.slice(MAX_ARCHIVED_EVENTS - 1).flatMap(expired =>
      ["mp4", "jpg"].map(extension => rm(path.join(root, `${expired.id}.${extension}`), { force: true }))));

    return picture;
  } finally {
    if (!published) await Promise.allSettled([rm(finalClip, { force: true }), rm(finalSnapshot, { force: true })]);
    await rm(stage, { recursive: true, force: true });
  }
}
