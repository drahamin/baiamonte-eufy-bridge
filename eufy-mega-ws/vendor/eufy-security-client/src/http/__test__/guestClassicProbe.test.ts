import { createECDH } from "crypto";
import { MegaHTTPApi } from "../megaApi";
import { SECURITY_PRESET_KEY, presetDecrypt, presetEncrypt, megaEncryptBody, megaDecryptBody, sharedKeyToAesKey } from "../megaCrypto";

jest.mock("../../logging", () => ({
  rootHTTPLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const SERIAL = "T8000TEST1";
const PATH = "/v2/event/app/get_all_video_record";

type Reply = { statusCode: number; body: string } | ((aes: Buffer) => { statusCode: number; body: string });

function guestApi(reply: Reply, seen: any[]) {
  const api = new MegaHTTPApi({ ab: "us", minRequestIntervalMs: 0 }) as any;
  api.setAuth("guest-token", "guest-user");
  api.tokenExpiresAt = Math.trunc(Date.now() / 1000) + 3600;
  api.megaDomain = "mega-us-pr.eufy.com";
  api.throttle = (fn: any) => fn;
  const peer = createECDH("prime256v1");
  peer.setPrivateKey(Buffer.alloc(32, 3));
  let shared = "";
  api.got = jest.fn(async (url: string, opts: any) => {
    seen.push({ url, opts });
    if (url.endsWith("/v3/openapi/oauth/key/exchange")) {
      const client = presetDecrypt(JSON.parse(opts.body).client_public_key, SECURITY_PRESET_KEY);
      shared = peer.computeSecret(Buffer.from(client, "hex")).toString("hex");
      return { statusCode: 200, body: JSON.stringify({ code: 0,
        data: { server_public_key: presetEncrypt(peer.getPublicKey("hex"), SECURITY_PRESET_KEY) } }) };
    }
    const aes = sharedKeyToAesKey(shared);
    seen[seen.length - 1].payload = JSON.parse(megaDecryptBody(opts.body, aes));
    return typeof reply === "function" ? reply(aes) : reply;
  });
  return api;
}

describe("classic Guest video history probe", () => {
  it("sends the signed, encrypted classic request once and decrypts the rows", async () => {
    const seen: any[] = [];
    const rows = [{ device_sn: SERIAL, storage_type: 1, start_time: 1 }];
    const api = guestApi(aes => ({ statusCode: 200,
      body: JSON.stringify({ code: 0, data: megaEncryptBody(JSON.stringify(rows), aes) }) }), seen);
    await expect(api.probeGuestClassicVideoEvents(SERIAL, "guest-home")).resolves.toEqual({
      stage: "catalog", status: 200, vendorCode: 0, envelope: "rows", rows,
    });
    expect(seen.map(s => s.url)).toEqual([
      "https://security-app.eufylife.com/v3/openapi/oauth/key/exchange",
      `https://security-app.eufylife.com${PATH}`,
    ]);
    expect(seen.every(request => request.opts.followRedirect === false && request.opts.retry.limit === 0)).toBe(true);
    const req = seen[1];
    expect(req.opts.headers["x-signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(req.opts.headers.authorization).toBe("guest-token");
    expect(req.opts.headers["content-type"]).toBe("text/plain");
    expect(req.payload).toEqual({
      device_sn: SERIAL, station_sn: "", house_id: "guest-home", start_time: expect.any(Number),
      end_time: expect.any(Number), exclude_guest: false, id: 0, id_type: 1, is_favorite: false, num: 40,
      pullup: true, shared: true, storage: 0, transaction: expect.stringMatching(/^\d{13}$/),
    });
    expect(req.payload.end_time - req.payload.start_time).toBe(7 * 86400);
    await expect(api.probeGuestClassicVideoEvents("")).rejects.toThrow("existing scoped session");
  });

  it("falls back to the all-devices house selector", async () => {
    const seen: any[] = [];
    const api = guestApi({ statusCode: 200, body: JSON.stringify({ code: 0, data: [] }) }, seen);
    await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toMatchObject({ envelope: "rows", rows: [] });
    expect(seen[1].payload.house_id).toBe("HOUSEID_ALL_DEVICE");
  });

  it("reports the HTTP status, vendor code and rejected field without any body content", async () => {
    const seen: any[] = [];
    const api = guestApi({ statusCode: 400, body: JSON.stringify({ code: 10001, msg: "Invalid House_ID value", data: "private" }) }, seen);
    await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
      stage: "catalog", status: 400, vendorCode: 10001, envelope: "missing", field: "house_id",
    });
  });

  it.each([200, 401])("keeps HTTP %i when the gateway answers with a non-JSON body", async statusCode => {
    const api = guestApi({ statusCode, body: "<html>private response</html>" }, []);
    await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({ stage: "catalog", status: statusCode, envelope: "non_json" });
  });

  it("flags a payload it cannot decrypt, and reports a failed key exchange", async () => {
    const api = guestApi({ statusCode: 200, body: JSON.stringify({ code: 0, data: "not-decryptable" }) }, []);
    await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
      stage: "catalog", status: 200, vendorCode: 0, envelope: "decrypt_failed",
    });
    const broken = guestApi({ statusCode: 200, body: "{}" }, []);
    broken.got = jest.fn(async () => ({ statusCode: 200, body: JSON.stringify({ code: 4404 }) }));
    await expect(broken.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
      stage: "key_exchange", status: 200, vendorCode: 4404, envelope: "exchange_failed",
    });
  });
});

it("does not retry the catalog or renegotiate after a vendor identity rejection", async () => {
  const seen: any[] = [];
  const api = guestApi({ statusCode: 200, body: JSON.stringify({ code: 4404 }) }, seen);
  await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toMatchObject({
    stage: "catalog", status: 200, vendorCode: 4404, envelope: "missing",
  });
  expect(seen.map(request => new URL(request.url).pathname)).toEqual([
    "/v3/openapi/oauth/key/exchange", PATH,
  ]);
});

it("attributes a non-JSON HTTP 401 to key exchange without sending the catalog request", async () => {
  const api = guestApi({ statusCode: 200, body: "{}" }, []);
  api.got = jest.fn(async () => ({ statusCode: 401, body: "<html>private</html>" }));
  await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
    stage: "key_exchange", status: 401, envelope: "exchange_failed",
  });
  expect(api.got).toHaveBeenCalledTimes(1);
  expect(api.got).toHaveBeenCalledWith(expect.stringContaining("/v3/openapi/oauth/key/exchange"),
    expect.objectContaining({ followRedirect: false }));
});

it("reports a redirect without following it or sending the catalog request", async () => {
  const api = guestApi({ statusCode: 200, body: "{}" }, []);
  api.got = jest.fn(async () => ({ statusCode: 307, body: JSON.stringify({ code: 0 }) }));
  await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
    stage: "key_exchange", status: 307, vendorCode: 0, envelope: "exchange_failed",
  });
  expect(api.got).toHaveBeenCalledTimes(1);
  expect(api.got.mock.calls[0][1].followRedirect).toBe(false);
});


it("preserves the catalog HTTP status when a JSON response has no result envelope", async () => {
  const seen: any[] = [];
  const api = guestApi({ statusCode: 401, body: "null" }, seen);
  await expect(api.probeGuestClassicVideoEvents(SERIAL)).resolves.toEqual({
    stage: "catalog", status: 401, envelope: "missing",
  });
  expect(seen.filter(request => request.url.endsWith(PATH))).toHaveLength(1);
});
