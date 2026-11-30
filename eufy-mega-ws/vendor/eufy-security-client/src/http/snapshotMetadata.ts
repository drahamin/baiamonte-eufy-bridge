import { Picture } from "./interfaces";

export type SnapshotEvidenceSource = "homebase_pro_aic" | "cloud_cover" | "push_motion";

/** Preserve provider capture times; downloading or replaying bytes is not a capture. */
export function snapshotCaptureTime(value: unknown, now = Date.now()): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  const numeric = Number(value);
  const millis = Number.isFinite(numeric)
    ? numeric < 100_000_000_000 ? numeric * 1000 : numeric
    : typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis) || millis < Date.UTC(2000, 0, 1) || millis > now + 5 * 60_000) return undefined;
  return new Date(millis).toISOString();
}

export function aicSnapshotCaptureTime(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const event = value as Record<string, unknown>;
  for (const field of ["start_time_millis", "startTimeMillis", "start_timestamp", "startTimestamp", "start_time", "startTime"]) {
    const captured = snapshotCaptureTime(event[field]);
    if (captured) return captured;
  }
  return undefined;
}

export function pictureWithCaptureEvidence(picture: Picture, capturedAt: string | undefined, source: SnapshotEvidenceSource): Picture {
  const verified = snapshotCaptureTime(capturedAt);
  return verified ? { ...picture, capturedAt: verified, source } : picture;
}

export function snapshotRequestKey(path: string, capturedAt: string | undefined): string {
  return JSON.stringify([path, capturedAt ?? null]);
}
