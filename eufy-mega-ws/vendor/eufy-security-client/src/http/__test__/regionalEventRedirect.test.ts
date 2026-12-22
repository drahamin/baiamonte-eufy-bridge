import { createECDH } from "crypto";
import { MegaHTTPApi } from "../megaApi";
import { MEGA_PRESET_KEY, presetDecrypt, presetEncrypt } from "../megaCrypto";

jest.mock("../../logging", () => ({
  rootHTTPLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const SERIAL = "T8000TEST1";

function regionalApi(eventReply: { statusCode: number; body: string }, seen: { url: string; opts: any }[]) {
  const api = new MegaHTTPApi({ ab: "us", minRequestIntervalMs: 0 }) as any;
  api.setAuth("guest-token", "guest-user");
  api.tokenExpiresAt = Math.trunc(Date.now() / 1000) + 3600;
  api.megaDomain = "mega-us-pr.eufy.com";
  api.throttle = (fn: any) => fn;
  const peer = createECDH("prime256v1");
  peer.setPrivateKey(Buffer.alloc(32, 5));
  api.got = jest.fn(async (url: string, opts: any) => {
    seen.push({ url, opts });
    if (url.endsWith("/openapi/oauth/key/exchange")) {
      return { statusCode: 200, body: JSON.stringify({ code: 0,
        data: { server_public_key: presetEncrypt(peer.getPublicKey("hex"), MEGA_PRESET_KEY) } }) };
    }
    return eventReply;
  });
  return api as { got: jest.Mock; getGuestLocalEventHistory: MegaHTTPApi["getGuestLocalEventHistory"] };
}

describe("ordinary regional Guest event lookup", () => {
  it("rejects a 3xx response with a success body and contacts no other destination", async () => {
    const seen: { url: string; opts: any }[] = [];
    const api = regionalApi({ statusCode: 307, body: JSON.stringify({ code: 0, data: [] }) }, seen);
    await expect(api.getGuestLocalEventHistory(SERIAL, "guest-home")).rejects.toThrow("rejected");
    const event = seen.filter(s => s.url.endsWith("/app/events/list"));
    expect(event).toHaveLength(1);
    expect(new URL(event[0].url).hostname).toMatch(/^app-event-us-pr\.eufy\.com$/);
    expect(seen.every(s => s.opts.followRedirect === false)).toBe(true);
    expect(seen.every(s => /^https:\/\/app-(event|openapi)-us-pr\.eufy\.com\//.test(s.url))).toBe(true);
    expect(api.got).toHaveBeenCalledTimes(seen.length);
  });

  it.each([4404, 4416, 403, 463])("does not retry a 3xx response that carries retryable code %i", async code => {
    const seen: { url: string; opts: any }[] = [];
    const api = regionalApi({ statusCode: 302, body: JSON.stringify({ code }) }, seen);
    await expect(api.getGuestLocalEventHistory(SERIAL, "guest-home")).rejects.toThrow("rejected");
    expect(seen.filter(s => s.url.endsWith("/app/events/list"))).toHaveLength(1);
    expect(seen.filter(s => s.url.endsWith("/openapi/oauth/key/exchange"))).toHaveLength(1);
  });

  it("still retries once after a 200 response that carries an identity rejection", async () => {
    const seen: { url: string; opts: any }[] = [];
    const api = regionalApi({ statusCode: 200, body: JSON.stringify({ code: 4404 }) }, seen);
    await expect(api.getGuestLocalEventHistory(SERIAL, "guest-home")).rejects.toThrow("rejected");
    expect(seen.filter(s => s.url.endsWith("/app/events/list"))).toHaveLength(2);
  });

  it("still accepts an ordinary 200 success", async () => {
    const seen: { url: string; opts: any }[] = [];
    const api = regionalApi({ statusCode: 200, body: JSON.stringify({ code: 0, data: [] }) }, seen);
    await expect(api.getGuestLocalEventHistory(SERIAL, "guest-home")).resolves.toEqual([]);
  });
});
