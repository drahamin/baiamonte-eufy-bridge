import { ImageDownloadEvidence, aicSnapshotCaptureTime, pictureWithCaptureEvidence, snapshotCaptureTime, snapshotRequestKey } from "./snapshotMetadata";

const now = Date.UTC(2026, 10, 30, 15);
beforeEach(() => jest.spyOn(Date, "now").mockReturnValue(now));
afterEach(() => jest.restoreAllMocks());
const captured = "2026-11-30T14:14:32.000Z";

test("provider seconds, milliseconds and zoned times resolve to the same capture", () => {
  const epoch = Date.parse(captured);
  expect(snapshotCaptureTime(epoch / 1000, now)).toBe(captured);
  expect(snapshotCaptureTime(String(epoch), now)).toBe(captured);
  expect(snapshotCaptureTime(captured, now)).toBe(captured);
  for (const invalid of [true, null, 0, "", "not a time", "2026-11-30T14:14:32", now + 600_000])
    expect(snapshotCaptureTime(invalid, now)).toBeUndefined();
});

test("AIC event capture metadata travels with the exact bytes without retaining private paths", () => {
  const time = aicSnapshotCaptureTime({ start_time_millis: Date.parse(captured), thumb_path: "private/path" });
  const data = Buffer.from("original JPEG bytes");
  const picture = pictureWithCaptureEvidence({ data, type: { ext: "jpg", mime: "image/jpeg" } }, time, "homebase_pro_aic");
  expect(picture.data).toBe(data);
  expect(picture.capturedAt).toBe(captured);
  expect(picture.source).toBe("homebase_pro_aic");
  expect(picture).not.toHaveProperty("thumb_path");
});

test("a stable URL with a new capture time bypasses URL-only deduplication", () => {
  expect(snapshotRequestKey("same-cover", captured)).not.toBe(snapshotRequestKey("same-cover", "2026-11-30T14:15:32.000Z"));
  expect(snapshotRequestKey("same-cover", captured)).toBe(snapshotRequestKey("same-cover", captured));
  const picture = { data: Buffer.from("bytes"), type: { ext: "jpg", mime: "image/jpeg" } };
  expect(pictureWithCaptureEvidence(picture, undefined, "cloud_cover")).toBe(picture);
});


test("motion push pictures retain the provider event time instead of download time", () => {
  const eventTime = Date.parse(captured) / 1000;
  const image = { data: Buffer.from("motion JPEG"), type: { ext: "jpg", mime: "image/jpeg" } };
  const picture = pictureWithCaptureEvidence(image, snapshotCaptureTime(eventTime), "push_motion");
  expect(picture.capturedAt).toBe(captured);
  expect(picture.source).toBe("push_motion");
  expect(picture.data).toBe(image.data);
});


test("local HomeBase replies retain capture context and mixed same-path requests stay undated", () => {
  const tracker = new ImageDownloadEvidence();
  const proof = { capturedAt: captured, source: "homebase_pro_aic" as const };
  tracker.note("/local/event.jpg", proof);
  expect(tracker.take("/local/event.jpg")).toEqual(proof);
  tracker.note("/stable.jpg", proof);
  tracker.note("/stable.jpg", { ...proof, capturedAt: "2026-11-30T14:15:32.000Z" });
  expect(tracker.take("/stable.jpg")).toBeUndefined();
  expect(tracker.take("/stable.jpg")).toBeUndefined();
  tracker.note("/stable.jpg", proof);
  tracker.note("/stable.jpg"); // A concurrent manual request has no timestamp.
  expect(tracker.take("/stable.jpg")).toBeUndefined();
  expect(tracker.take("/stable.jpg")).toBeUndefined();
});

test("silent downloads cannot grow capture-context memory or rebind late replies", () => {
  const tracker = new ImageDownloadEvidence();
  const proof = { capturedAt: captured, source: "cloud_cover" as const };
  for (let index = 0; index < 129; index++) tracker.note(`/silent/${index}.jpg`, proof);
  expect(tracker.take("/silent/0.jpg")).toBeUndefined();
  tracker.note("/later.jpg", proof);
  expect(tracker.take("/later.jpg")).toBeUndefined();
});


test("Pro recording UTC milliseconds date a thumbnail even when display time has no zone", () => {
  expect(aicSnapshotCaptureTime({
    start_utc: Date.parse(captured), start_time: "2026-11-30 15:14:32", time_zone: "+0100",
  })).toBe(captured);
  expect(aicSnapshotCaptureTime({ startUtc: String(Date.parse(captured)) })).toBe(captured);
  expect(aicSnapshotCaptureTime({ start_utc: null, start_time: "2026-11-30 14:14:32" })).toBeUndefined();
});
