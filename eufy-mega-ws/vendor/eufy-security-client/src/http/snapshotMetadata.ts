import { Picture } from "./interfaces";

export type SnapshotEvidenceSource = "homebase_pro_aic" | "homebase_event" | "cloud_cover" | "push_motion";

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
  for (const field of ["start_utc", "startUtc", "start_time_millis", "startTimeMillis", "start_timestamp", "startTimestamp", "start_time", "startTime"]) {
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

export interface SnapshotCaptureEvidence {
  capturedAt: string;
  source: SnapshotEvidenceSource;
}

/** A file-only reply cannot disambiguate overlapping requests for different versions. */
export class ImageDownloadEvidence {
  private entries = new Map<string, { pending: number; evidence?: SnapshotCaptureEvidence; ambiguous: boolean }>();
  private exhausted = false;

  note(file: string, evidence?: SnapshotCaptureEvidence): void {
    if (this.exhausted) return;
    if (file.length > 4096 || (!this.entries.has(file) && this.entries.size >= 128)) {
      // Never evict a timed-out request and then stamp its late reply as a newer
      // request. Disable metadata rather than weaken correlation or grow memory.
      this.exhausted = true;
      this.entries.clear();
      return;
    }
    const capturedAt = snapshotCaptureTime(evidence?.capturedAt);
    const proof = capturedAt && evidence ? { capturedAt, source: evidence.source } : undefined;
    const existing = this.entries.get(file);
    if (existing) {
      existing.pending++;
      existing.ambiguous ||= !proof || !existing.evidence || existing.evidence.capturedAt !== proof.capturedAt || existing.evidence.source !== proof.source;
    } else {
      this.entries.set(file, { pending: 1, evidence: proof, ambiguous: !proof });
    }
  }

  take(file: string): SnapshotCaptureEvidence | undefined {
    if (this.exhausted) return undefined;
    const entry = this.entries.get(file);
    if (!entry) return undefined;
    entry.pending--;
    if (entry.pending === 0) this.entries.delete(file);
    return entry.ambiguous ? undefined : entry.evidence;
  }
}
