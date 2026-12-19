import type { RawPushMessage, PushMessage } from "../models";
import { PushNotificationService } from "../service";

const fixture = (fields: Record<string, unknown>) => ({
  payload: { type: "2", station_sn: "T8030TEST123", device_sn: "T8160TEST123", payload: { channel: 2, ...fields } },
} as RawPushMessage);

function normalize(isolated: boolean, raw: RawPushMessage) {
  const service = Object.assign(Object.create(PushNotificationService.prototype), { isolated });
  return (service as unknown as { _normalizePushMessage: (message: RawPushMessage) => PushMessage })._normalizePushMessage(raw);
}

test("preserves omitted storage on the isolated listener and retains normal HomeBase defaults", () => {
  expect(normalize(true, fixture({})).storage_type).toBeUndefined();
  expect(normalize(false, fixture({})).storage_type).toBe(1);
});

test("isolated listener reports the exact supplied file, image and storage fields", () => {
  expect(normalize(true, fixture({ file_path: "fixture-path", pic_url: "https://fixture.invalid/image", storage_type: "2" }))).toMatchObject({
    file_path: "fixture-path", pic_url: "https://fixture.invalid/image", storage_type: 2,
  });
});

test("keeps a validated compact Guest recording stamp without rewriting the reported path", () => {
  const stamp = "20261215103211";
  const raw = fixture({ c: 2, p: stamp, k: 0, storage_type: 1 });
  const guest = normalize(true, raw);
  expect(guest.guest_compact_recording_stamp).toBe(true);
  expect(guest.file_path).toBeUndefined();
  expect(guest.guest_recording_stamp).toBe(stamp);
  expect(guest.storage_type).toBe(1);
  expect(normalize(false, raw).guest_compact_recording_stamp).toBeUndefined();
  for (const invalid of [stamp + "\n", Number(stamp), "/fixture/" + stamp]) {
    expect(normalize(true, fixture({ p: invalid })).guest_compact_recording_stamp).toBe(false);
    expect(normalize(true, fixture({ p: invalid })).guest_recording_stamp).toBeUndefined();
  }
});
