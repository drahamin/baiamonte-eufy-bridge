import { MegaHTTPApi } from "../megaApi";
import { megaDecryptBody, sharedKeyToAesKey } from "../megaCrypto";

jest.mock("../../logging", () => ({
  rootHTTPLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const paths = [
  "https://app-push-us-pr.eufy.com/app/push/register_push_token",
  "https://security-app.eufylife.com/v1/apppush/register_push_token",
  "https://security-app.eufylife.com/v1/app/review/app_push_check",
];

function guest() {
  const api = new MegaHTTPApi({ ab: "us", minRequestIntervalMs: 0 });
  api.setAuth("fixture-guest-token", "fixture-user");
  type Request = { body: string; headers: Record<string, string>; followRedirect: boolean; retry: { limit: number } };
  const internal = api as unknown as {
    tokenExpiresAt: number;
    throttle: <T>(fn: () => Promise<T>) => () => Promise<T>;
    got: jest.Mock<Promise<{ statusCode: number; body: string }>, [string, Request]>;
  };
  internal.throttle = fn => fn;
  internal.tokenExpiresAt = Math.trunc(Date.now() / 1000) + 3600;
  const identity = { keyIdent: "fixture-key", sharedKey: "03".repeat(32) };
  jest.spyOn(api, "keyExchange").mockResolvedValue(identity as Awaited<ReturnType<MegaHTTPApi["keyExchange"]>>);
  internal.got = jest.fn(async () => ({ statusCode: 200, body: '{"code":0}' }));
  return { api, requests: internal.got, aes: sharedKeyToAesKey(identity.sharedKey) };
}

test("registers one isolated Guest token on both backends and then checks Security", async () => {
  const { api, requests, aes } = guest();
  await expect(api.registerGuestSavedPushToken("fixture-push", new AbortController().signal)).resolves.toEqual({
    stage: "security_check", status: "registered",
  });
  expect(requests.mock.calls.map(([url]) => url)).toEqual(paths);
  expect(requests.mock.calls.map(([, options]) => JSON.parse(megaDecryptBody(options.body, aes)))).toEqual([
    { token: "fixture-push", is_notification_enable: true, voip_token: "" },
    { token: "fixture-push", is_notification_enable: true, transaction: expect.stringMatching(/^\d{13}$/) },
    { app_type: "eufySecurity", transaction: expect.stringMatching(/^\d{13}$/) },
  ]);
  for (const [, request] of requests.mock.calls) {
    expect(request.headers.authorization).toBe("fixture-guest-token");
    expect(request.followRedirect).toBe(false);
    expect(request.retry.limit).toBe(0);
  }
});

test.each(["mega_register", "security_register", "security_check"] as const)("stops after rejection at %s", async stage => {
  const { api, requests } = guest();
  const step = ["mega_register", "security_register", "security_check"].indexOf(stage);
  requests.mockImplementation(async url => ({ statusCode: 200, body: JSON.stringify({ code: url === paths[step] ? 4404 : 0 }) }));
  await expect(api.registerGuestSavedPushToken("fixture-push", new AbortController().signal)).resolves.toEqual({
    stage, status: "registration_rejected", vendorCode: 4404,
  });
  expect(requests.mock.calls.map(([url]) => url)).toEqual(paths.slice(0, step + 1));
});

test("does not start the Security leg after cancellation", async () => {
  const { api, requests } = guest();
  const controller = new AbortController();
  requests.mockImplementationOnce(async () => {
    controller.abort();
    return { statusCode: 200, body: '{"code":0}' };
  });
  await expect(api.registerGuestSavedPushToken("fixture-push", controller.signal)).resolves.toMatchObject({
    status: "registration_failed",
  });
  expect(requests.mock.calls.map(([url]) => url)).toEqual(paths.slice(0, 1));
});
