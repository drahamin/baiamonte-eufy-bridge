import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AudioCodec, VideoCodec } from "../../p2p/types";
import { archiveGuestSavedMedia, isNewGuestSavedEvent, readGuestSavedPicture } from "../guestSavedMedia";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const testWithFfmpeg = hasFfmpeg ? it : it.skip;
const binding = "fixture-guest";
const camera = "T8160FIXTURE1";
const station = "T8030FIXTURE1";

testWithFfmpeg.each([
  ["h264", "libx264", VideoCodec.H264],
  ["hevc", "libx265", VideoCodec.H265],
] as const)("validates %s, publishes a native still, and restores only the exact Guest archive", async (format, encoder, codec) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guest-archive-test-"));
  try {
    const video = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
      "color=c=navy:s=320x180:r=15", "-t", "1", "-c:v", encoder,
      ...(format === "hevc" ? ["-x265-params", "log-level=error:pools=1"] : []),
      "-f", format, "pipe:1"]);
    const audio = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=880:sample_rate=16000", "-t", "1", "-c:a", "aac", "-f", "adts", "pipe:1"]);
    const media = {
      video, audio, metadata: { videoCodec: codec, videoWidth: 320, videoHeight: 180,
        videoFPS: 15, audioCodec: AudioCodec.AAC },
    };
    const eventTime = Date.now() - 1000;
    const signal = new AbortController().signal;
    const first = await archiveGuestSavedMedia(root, binding, camera, station, 2, eventTime, media, signal);
    expect(first).toMatchObject({ capturedAt: new Date(eventTime).toISOString(), source: "homebase_event" });
    expect(first?.data.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
    expect((await readFile(path.join(root, `${first?.savedClipId}.mp4`))).subarray(4, 8).toString()).toBe("ftyp");
    expect(await readGuestSavedPicture(root, binding, camera)).toEqual(first);
    expect(await readGuestSavedPicture(root, "different-guest", camera)).toBeUndefined();
    expect(await isNewGuestSavedEvent(root, binding, camera, eventTime)).toBe(false);
    expect(await archiveGuestSavedMedia(root, binding, camera, station, 2, eventTime, media, signal)).toBeUndefined();
    await expect(archiveGuestSavedMedia(root, binding, camera, station, 2, eventTime + 1,
      { ...media, video: Buffer.from("not a video") }, signal)).rejects.toThrow();
    expect(await readGuestSavedPicture(root, binding, camera)).toEqual(first);
    expect((await readdir(root)).sort()).toHaveLength(3);
    const second = await archiveGuestSavedMedia(root, binding, camera, station, 2, eventTime + 2, media, signal);
    expect(second?.savedClipId).not.toBe(first?.savedClipId);
    expect(await readGuestSavedPicture(root, binding, camera)).toEqual(second);
    expect(second?.savedClips).toEqual([
      { id: second?.savedClipId, eventTime: eventTime + 2 },
      { id: first?.savedClipId, eventTime },
    ]);
    expect((await readdir(root)).sort()).toHaveLength(5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
