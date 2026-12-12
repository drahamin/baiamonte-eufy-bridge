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
