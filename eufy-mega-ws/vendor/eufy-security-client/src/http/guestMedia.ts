import type { Picture } from "./interfaces";
import { isSharedCloudCover } from "./megaTransition";

/** A Guest cover may already be a direct, authorized HTTPS still. */
export async function readGuestCover(url: string, maxBytes: number): Promise<Picture> {
  if (!isSharedCloudCover(url) || new URL(url).port) throw new Error("Invalid Guest still URL");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Guest still unavailable");
  }
  const length = Number(response.headers.get("content-length"));
  if (length > maxBytes) {
    await response.body.cancel();
    throw new Error("Guest still exceeded its byte limit");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) throw new Error("Guest still exceeded its byte limit");
      chunks.push(Buffer.from(part.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const data = Buffer.concat(chunks, total);
  if (data.length > 4 && data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9)
    return { data, type: { ext: "jpg", mime: "image/jpeg" } };
  if (data.length >= 32 && data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      data.toString("ascii", 12, 16) === "IHDR" && data.toString("ascii", data.length - 8, data.length - 4) === "IEND")
    return { data, type: { ext: "png", mime: "image/png" } };
  if (data.length >= 20 && data.toString("ascii", 0, 4) === "RIFF" &&
      data.toString("ascii", 8, 12) === "WEBP" && data.readUInt32LE(4) + 8 === data.length)
    return { data, type: { ext: "webp", mime: "image/webp" } };
  throw new Error("Guest still was not a supported image");
}
