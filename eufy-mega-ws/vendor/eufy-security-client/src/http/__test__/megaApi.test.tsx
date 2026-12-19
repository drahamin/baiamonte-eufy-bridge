import { createCipheriv } from "node:crypto";
import { gzipSync } from "node:zlib";
import { megaDecryptBody } from "../megaCrypto";
import {
  buildObservedMegaProductCatalogs,
  MegaHTTPApi,
  megaLoginHash,
  summarizeMegaHouseInventory,
  type MegaSession,
} from "../megaApi";
import { megaEncryptBody, sharedKeyToAesKey, type MegaIdentity } from "../megaCrypto";

jest.mock("../../logging", () => ({
  rootHTTPLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

/**
 * Build a MegaHTTPApi whose network layer is fully mocked: a single `got` stub feeds
 * queued responses, and p-throttle is a pass-through. Returns the api + the list of
 * captured requests so tests can assert on headers/body.
 */
async function makeApi(responseQueue: Array<{ statusCode: number; body: string }>) {
  const requests: Array<{ url: string; headers: Record<string, string>; body?: string; json?: unknown }> = [];
  const gotStub = jest.fn(async (url: string, opts: any) => {
    requests.push({ url, headers: opts.headers ?? {}, body: opts.body, json: opts.json });
    const resp = responseQueue.shift() ?? { statusCode: 200, body: "{}" };
    // estimate_domain uses responseType "json" → got returns parsed body.
    if (opts.responseType === "json") return { statusCode: resp.statusCode, body: JSON.parse(resp.body) };
    return { statusCode: resp.statusCode, body: resp.body };
  });

  const api = new MegaHTTPApi({ ab: "fr", osType: "android", minRequestIntervalMs: 0 });
  // Bypass init()'s dynamic imports.
  (api as any).got = gotStub;
  (api as any).throttle = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => fn;
  return { api, requests, gotStub };
}

/** A deterministic fake cluster identity so we can encrypt/decrypt response bodies in tests. */
function fakeIdentity(): MegaIdentity {
  return {
    keyIdent: "00112233445566778899aabbccddeeff",
    sharedKey: "a379aa6966ef2eac85b65201f85213399ccb9a8692edb9eb333030c8bdfba364",
    clientPublicKey: "04",
  };
}

describe("MegaHTTPApi", () => {
  it("synthesizes read-only per-product catalogs without values or identifiers", () => {
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T87A0",
          device_sn: "private-serial",
          params: [
            { param_type: 1011, param_value: "private-value" },
            { param_type: 60001, param_value: "other-private-value" },
          ],
        },
      ],
    });
    expect(catalogs.T87A0.data_point_list).toEqual([
      expect.objectContaining({ dp_id: 1011, code: "CAMERA_PIR", mode: "ro", known: true }),
      expect.objectContaining({
        dp_id: 60001,
        code: "WIFI_PASSWORD_FIELD",
        mode: "ro",
        known: true,
        classification: "sensitive_network_credential",
      }),
    ]);
    expect(JSON.stringify(catalogs)).not.toContain("private-serial");
    expect(JSON.stringify(catalogs)).not.toContain("private-value");
  });

  it("names verified HomeBase Pro fields, classifies reserved blocks, and emits only safe value shapes", () => {
    const privateSimEnvelope = Buffer.from(JSON.stringify({ iccid: "private-card-id", slot: 1 })).toString("base64");
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T9000",
          params: [
            { param_type: 6221, param_value: Buffer.from(JSON.stringify({ signal: 4 })).toString("base64") },
            { param_type: 6226, param_value: "modem.version.private" },
            { param_type: 61400, param_value: privateSimEnvelope },
            { param_type: 5006, param_value: "" },
            { param_type: 6287, param_value: "private-opaque-value" },
          ],
        },
        { device_model: "T9999", params: [{ param_type: 6221, param_value: "0" }] },
      ],
    });
    const homeBaseCatalog = catalogs.T9000.data_point_list;

    expect(homeBaseCatalog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dp_id: 6221,
          code: "HOMEBASE_PRO_LTE_DIAGNOSTICS",
          confidence: "verified",
          known: true,
          value_profiles: ["base64_json_object"],
        }),
        expect.objectContaining({
          dp_id: 61400,
          code: "HOMEBASE_PRO_SIM_SLOT_1_STATUS",
          confidence: "verified",
          known: true,
          value_profiles: ["base64_json_object"],
        }),
        expect.objectContaining({
          dp_id: 5006,
          confidence: "classified",
          classification: "homebase_pro_cellular_reserved",
          known: false,
        }),
        expect.objectContaining({
          dp_id: 6287,
          confidence: "classified",
          classification: "station_platform",
          known: false,
        }),
      ])
    );
    expect(catalogs.T9999.data_point_list).toEqual([
      expect.objectContaining({ dp_id: 6221, confidence: "unresolved", known: false }),
    ]);
    const serialized = JSON.stringify(homeBaseCatalog);
    expect(serialized).not.toContain("private-card-id");
    expect(serialized).not.toContain("private-opaque-value");
    expect(serialized).not.toContain("modem.version.private");
  });

  it("separates verified, classified, and unresolved IDs in redacted inventory totals", () => {
    const summary = summarizeMegaHouseInventory({
      devices: [
        {
          device_model: "T9000",
          params: [{ param_type: 6221 }, { param_type: 5006 }, { param_type: 6287 }, { param_type: 7777 }],
        },
      ],
    });
    expect(summary.parameters).toEqual(
      expect.objectContaining({
        types: ["5006", "6221", "6287", "7777"],
        knownTypes: ["6221"],
        classifiedTypes: ["5006", "6287"],
        unknownTypes: ["7777"],
      })
    );
  });

  it("classifies the observed SoloCam E42 field without assigning an unsupported semantic control", () => {
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        { device_model: "T8171", params: [{ param_type: 60013, param_value: "1" }] },
        { device_model: "T9999", params: [{ param_type: 60013, param_value: "1" }] },
      ],
    });

    expect(catalogs.T8171.data_point_list).toEqual([
      expect.objectContaining({
        dp_id: 60013,
        confidence: "classified",
        classification: "camera_configuration",
        mode: "ro",
        known: false,
      }),
    ]);
    expect(catalogs.T9999.data_point_list).toEqual([
      expect.objectContaining({ dp_id: 60013, confidence: "unresolved", known: false }),
    ]);
  });

  it("promotes the structured power-source schema without exposing its value", () => {
    const catalog = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T8173",
          params: [
            { param_type: 6445, param_value: JSON.stringify({ power_source: 5 }) },
            { param_type: 1067, param_value: "0" },
          ],
        },
      ],
    }).T8173.data_point_list;
    expect(catalog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dp_id: 6445,
          code: "DEVICE_POWER_SOURCE_MODE",
          confidence: "verified",
          known: true,
          value_profiles: ["json_object"],
        }),
        expect.objectContaining({
          dp_id: 1067,
          confidence: "classified",
          classification: "camera_platform",
          known: false,
        }),
      ])
    );
    expect(JSON.stringify(catalog)).not.toContain('power_source":5');
  });

  it("names current-app camera and Smart Display fields without retaining values", () => {
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T817L",
          params: [
            { param_type: 6037, param_value: Buffer.from(JSON.stringify({ start_time: "private-time" })).toString("base64") },
            { param_type: 6082, param_value: "75" },
            { param_type: 6201, param_value: "private-preset-zone" },
            { param_type: 6257, param_value: "1" },
            { param_type: 9208, param_value: "1" },
            {
              param_type: 9209,
              param_value: JSON.stringify({ brightness: 128, contrast: 128, saturation: 128, sharpness: 0 }),
            },
          ],
        },
        {
          device_model: "T87A0",
          params: [
            { param_type: 8005, param_value: "private-display-name" },
            { param_type: 8006, param_value: "private-display-model" },
          ],
        },
      ],
    });
    expect(catalogs.T817L.data_point_list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dp_id: 6037,
          code: "INDOOR_SPAN_CRUISE_SCHEDULE",
          known: true,
          value_shapes: ["object{start_time:string}"],
        }),
        expect.objectContaining({ dp_id: 6082, code: "INDOOR_SPOT_BRIGHTNESS", known: true }),
        expect.objectContaining({ dp_id: 6201, code: "PRESET_ZONE", known: true }),
        expect.objectContaining({ dp_id: 6257, code: "PRE_RECORD", known: true }),
        expect.objectContaining({ dp_id: 9208, code: "IMAGE_HDR", known: true }),
        expect.objectContaining({
          dp_id: 9209,
          code: "IMAGE_TUNING",
          known: true,
          value_shapes: ["object{brightness:integer,contrast:integer,saturation:integer,sharpness:integer}"],
        }),
      ])
    );
    expect(catalogs.T87A0.data_point_list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dp_id: 8005, code: "DISPLAY_MODEL_NAME", known: true }),
        expect.objectContaining({ dp_id: 8006, code: "DISPLAY_MODEL_CODE", known: true }),
      ])
    );
    expect(JSON.stringify(catalogs)).not.toContain("private-");
  });

  it("uses model-scoped structural evidence to classify undocumented camera configuration fields", () => {
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T817L",
          params: [
            { param_type: 6270, param_value: JSON.stringify({ enable: 0, mode: 0, duration: 0, start_time: 0 }) },
            { param_type: 6463, param_value: JSON.stringify({ timeout: 0 }) },
            { param_type: 6464, param_value: JSON.stringify({ mode: 0 }) },
          ],
        },
        {
          device_model: "T84A1",
          params: [{ param_type: 6344, param_value: JSON.stringify({ start_h: "23", start_m: "0", end_h: "6", end_m: "0" }) }],
        },
        {
          device_model: "T86P2",
          params: [{ param_type: 6431, param_value: JSON.stringify({ enable: 1, is_back: 1 }) }],
        },
        { device_model: "T9999", params: [{ param_type: 6431, param_value: "0" }] },
      ],
    });
    expect(catalogs.T817L.data_point_list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dp_id: 6270, confidence: "classified", classification: "camera_schedule" }),
        expect.objectContaining({ dp_id: 6463, confidence: "classified", classification: "camera_configuration" }),
        expect.objectContaining({ dp_id: 6464, confidence: "classified", classification: "camera_configuration" }),
      ])
    );
    expect(catalogs.T84A1.data_point_list[0]).toEqual(
      expect.objectContaining({ dp_id: 6344, confidence: "classified", classification: "wall_light_schedule" })
    );
    expect(catalogs.T86P2.data_point_list[0]).toEqual(
      expect.objectContaining({ dp_id: 6431, confidence: "classified", classification: "camera_ptz" })
    );
    expect(catalogs.T9999.data_point_list[0]).toEqual(
      expect.objectContaining({ dp_id: 6431, confidence: "unresolved", classification: "unresolved" })
    );
  });

  it("classifies current observed product blocks without inventing verified semantics", () => {
    const catalogs = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T817L",
          params: [
            { param_type: 1423, param_value: "0" },
            { param_type: 6461, param_value: JSON.stringify({ enable: 1 }) },
            { param_type: 9207, param_value: "[]" },
            { param_type: 9210, param_value: "1" },
          ],
        },
        {
          device_model: "T84A1",
          params: [{ param_type: 6331, param_value: "0" }],
        },
        {
          device_model: "T8442",
          params: [{ param_type: 7000, param_value: "1" }],
        },
        {
          device_model: "T87A0",
          params: [
            { param_type: 8002, param_value: "1" },
            { param_type: 8003, param_value: "1.2.3" },
            { param_type: 8004, param_value: "opaque" },
          ],
        },
      ],
    });

    expect(catalogs.T817L.data_point_list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dp_id: 1423, confidence: "classified", classification: "camera_platform" }),
        expect.objectContaining({ dp_id: 6461, confidence: "classified", classification: "camera_configuration" }),
        expect.objectContaining({ dp_id: 9207, confidence: "classified", classification: "mega_capability" }),
        expect.objectContaining({ dp_id: 9210, confidence: "classified", classification: "mega_capability" }),
      ])
    );
    expect(catalogs.T84A1.data_point_list[0]).toEqual(
      expect.objectContaining({ dp_id: 6331, confidence: "classified", classification: "wall_light_camera_platform" })
    );
    expect(catalogs.T8442.data_point_list[0]).toEqual(
      expect.objectContaining({ dp_id: 7000, confidence: "classified", classification: "wired_camera_platform" })
    );
    expect(catalogs.T87A0.data_point_list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dp_id: 8002, confidence: "classified", classification: "smart_display_platform" }),
        expect.objectContaining({ dp_id: 8003, confidence: "classified", classification: "smart_display_firmware" }),
        expect.objectContaining({ dp_id: 8004, confidence: "classified", classification: "smart_display_configuration" }),
      ])
    );
  });

  it("retains only field/type fingerprints for unresolved structured values", () => {
    const catalog = buildObservedMegaProductCatalogs({
      devices: [
        {
          device_model: "T9999",
          params: [
            {
              param_type: 7777,
              param_value: JSON.stringify({ enabled: true, count: 3, serial: "private-serial", nested: { secret: 1 } }),
            },
          ],
        },
      ],
    }).T9999.data_point_list[0];
    expect(catalog).toEqual(
      expect.objectContaining({
        confidence: "unresolved",
        value_profiles: ["json_object"],
        value_shapes: ["object{count:integer,enabled:boolean,nested:object,serial:string}"],
      })
    );
    expect(JSON.stringify(catalog)).not.toContain("private-serial");
    expect(JSON.stringify(catalog)).not.toContain("secret");
  });

  afterEach(() => jest.clearAllMocks());

  describe("clusterHost", () => {
    it("maps a service to the EU regional host for non-us ab", async () => {
      const { api } = await makeApi([]);
      expect(api.clusterHost("passport")).toBe("app-passport-eu-pr.eufy.com");
      expect(api.clusterHost("openapi")).toBe("app-openapi-eu-pr.eufy.com");
      expect(api.clusterHost("push")).toBe("app-push-eu-pr.eufy.com");
    });

    it("maps to us hosts when ab is us", async () => {
      const api = new MegaHTTPApi({ ab: "us" });
      expect(api.clusterHost("passport")).toBe("app-passport-us-pr.eufy.com");
    });

    it("derives the host from the estimate_domain result (server decides the region)", async () => {
      const { api } = await makeApi([]);
      // Simulate a region the bootstrap guess would NOT produce.
      (api as any).megaDomain = "mega-in-pr.eufy.com";
      expect(api.clusterHost("passport")).toBe("app-passport-in-pr.eufy.com");
      expect(api.clusterHost("openapi")).toBe("app-openapi-in-pr.eufy.com");
    });
  });

  describe("megaLoginHash", () => {
    it("is salted with the openudid (different device id → different hash)", () => {
      const a = megaLoginHash("a@b.c", "pw", "udidA".padEnd(32, "0"));
      const b = megaLoginHash("a@b.c", "pw", "udidB".padEnd(32, "0"));
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[0-9a-f]{64}$/);
    });

    it("changes when credentials change, stable otherwise", () => {
      const salt = "deadbeef".padEnd(32, "0");
      expect(megaLoginHash("a@b.c", "pw", salt)).toBe(megaLoginHash("a@b.c", "pw", salt));
      expect(megaLoginHash("a@b.c", "pw", salt)).not.toBe(megaLoginHash("a@b.c", "pw2", salt));
    });
  });

  describe("openudid seeding", () => {
    it("uses the provided openudid (stable device id) instead of a fresh random one", async () => {
      const api = new MegaHTTPApi({ ab: "fr", openudid: "deadbeefdeadbeefdeadbeefdeadbeef" });
      expect((api as any).openudid).toBe("deadbeefdeadbeefdeadbeefdeadbeef");
    });

    it("generates a random openudid when none is provided", async () => {
      const api = new MegaHTTPApi({ ab: "fr" });
      expect((api as any).openudid).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  describe("session persistence", () => {
    it("export/restore round-trips token, user, identities and openudid", async () => {
      const { api } = await makeApi([]);
      api.setAuth("tok123", "user456");
      (api as any).tokenExpiresAt = 9999999999;
      (api as any).identities.set("app-openapi-eu-pr.eufy.com", fakeIdentity());

      const session = api.exportSession("loginhashabc");
      expect(session.cloud_token).toBe("tok123");
      expect(session.user_id).toBe("user456");
      expect(session.login_hash).toBe("loginhashabc");
      expect(session.identities!["app-openapi-eu-pr.eufy.com"].sharedKey).toBe(fakeIdentity().sharedKey);

      const { api: api2 } = await makeApi([]);
      api2.restoreSession(session);
      expect(api2.hasValidSession()).toBe(true);
      expect(api2.getIdentity("app-openapi-eu-pr.eufy.com")?.keyIdent).toBe(fakeIdentity().keyIdent);
    });

    it("hasValidSession is false without a token", async () => {
      const { api } = await makeApi([]);
      expect(api.hasValidSession()).toBe(false);
    });

    it("hasValidSession is false when the token is expired", async () => {
      const { api } = await makeApi([]);
      const session: MegaSession = {
        ab: "fr",
        openudid: "abc",
        cloud_token: "t",
        user_id: "u",
        cloud_token_expiration: 1, // far in the past (unix seconds)
      };
      api.restoreSession(session);
      expect(api.hasValidSession()).toBe(false);
    });

    it("gtoken header = md5(user_id) once authenticated", async () => {
      const { api } = await makeApi([]);
      expect((api as any).gtoken).toBeUndefined();
      api.setAuth("t", "user456");
      expect((api as any).gtoken).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  describe("identity eviction on signature/negotiate errors", () => {
    it("clears cached identities on a 4404/4416 response to force a re-handshake", async () => {
      const { api } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 4416, msg: "signature error" }) },
      ]);
      api.setAuth("tok", "user456");
      (api as any).identities.set("app-openapi-eu-pr.eufy.com", fakeIdentity());

      await (api as any).signedPost("app-things-eu-pr.eufy.com", "/app/things/x", {}, fakeIdentity());

      expect((api as any).identities.size).toBe(0);
    });

    it("keeps identities on a normal (code:0) response", async () => {
      const { api } = await makeApi([{ statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok" }) }]);
      (api as any).identities.set("app-openapi-eu-pr.eufy.com", fakeIdentity());

      await (api as any).signedPost("app-things-eu-pr.eufy.com", "/app/things/x", {}, fakeIdentity());

      expect((api as any).identities.size).toBe(1);
    });
  });

  describe("estimateDomain", () => {
    it("parses domain + product_domains and posts cleartext {ab, mode:1}", async () => {
      const { api, requests } = await makeApi([
        {
          statusCode: 200,
          body: JSON.stringify({
            code: 0,
            msg: "success!",
            data: { domain: "mega-eu-pr.eufy.com", product_domains: { eufy_security: "security-app-eu.eufylife.com" } },
          }),
        },
      ]);
      const domains = await api.estimateDomain();
      expect(domains.eufy_security).toBe("security-app-eu.eufylife.com");
      expect(requests[0].url).toContain("/passport/estimate_domain");
      expect(requests[0].json).toEqual({ ab: "fr", mode: 1 });
    });
  });

  describe("signed requests (via registerPushToken)", () => {
    beforeEach(() => {
      // Avoid a real key/exchange: pre-seed the cluster identity.
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockImplementation(async function (
        this: MegaHTTPApi,
        host: string
      ) {
        const id = fakeIdentity();
        (this as any).identities.set(host, id);
        return id;
      });
    });

    it("sends the decompiled push body and the full signature header set", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "success!" }) },
      ]);
      api.setAuth("authtok", "user456");

      const res = await api.registerPushToken("fcmTOKEN123");
      expect(res.code).toBe(0);

      const req = requests.at(-1)!;
      expect(req.url).toBe("https://app-push-eu-pr.eufy.com/app/push/register_push_token");

      // Body is the encrypted blob; decrypt it back and assert the exact decompiled shape.
      const decrypted = JSON.parse(megaDecrypt(req.body!, fakeIdentity().sharedKey));
      expect(decrypted).toEqual({ token: "fcmTOKEN123", is_notification_enable: true, voip_token: "fcmTOKEN123" });

      // Header set required by the APISIX/WAF front + auth.
      expect(req.headers["app-name"]).toBe("eufy_mega");
      expect(req.headers["os-type"]).toBe("android");
      expect(req.headers["x-encryption-info"]).toBe("algo_ecdh");
      expect(req.headers["x-key-ident"]).toBe(fakeIdentity().keyIdent);
      expect(req.headers["x-signature"]).toMatch(/^[0-9a-f]{64}$/);
      expect(req.headers["x-request-ts"]).toMatch(/^\d+$/);
      expect(req.headers["x-request-once"]).toMatch(/^[0-9a-f]{32}$/);
      expect(req.headers.gtoken).toMatch(/^[0-9a-f]{32}$/);
      expect(req.headers["x-auth-token"]).toBe("authtok");
      expect(req.headers.authorization).toBe("authtok");
    });

    it("rekeys and retries once when a persisted identity is rejected", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 4404, msg: "get identity error" }) },
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "success!" }) },
      ]);
      api.setAuth("authtok", "user456");

      const result = await api.registerPushToken("fcmTOKEN123");

      expect(result.code).toBe(0);
      expect(requests).toHaveLength(2);
      expect(MegaHTTPApi.prototype.keyExchange).toHaveBeenCalledTimes(2);
      expect(requests[0].headers["x-request-once"]).not.toBe(requests[1].headers["x-request-once"]);
    });

    it("does not loop when the replacement identity is also rejected", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 4404, msg: "get identity error" }) },
        { statusCode: 200, body: JSON.stringify({ code: 4404, msg: "get identity error" }) },
      ]);
      api.setAuth("authtok", "user456");

      const result = await api.registerPushToken("fcmTOKEN123");

      expect(result.code).toBe(4404);
      expect(requests).toHaveLength(2);
      expect(MegaHTTPApi.prototype.keyExchange).toHaveBeenCalledTimes(2);
    });
  });

  describe("login + 2FA flow", () => {
    beforeEach(() => {
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockImplementation(async function (
        this: MegaHTTPApi,
        host: string
      ) {
        const id = fakeIdentity();
        (this as any).identities.set(host, id);
        return id;
      });
    });

    const encReply = (obj: unknown) =>
      JSON.stringify({
        code: 0,
        msg: "success!",
        data: megaEncryptBody(JSON.stringify(obj), sharedKeyToAesKey(fakeIdentity().sharedKey)),
      });

    it("returns code 26052 and stores a provisional token when 2FA is required", async () => {
      const { api } = await makeApi([
        {
          statusCode: 200,
          body: encReply({
            auth_token: "provisional",
            user_id: "u1",
            token_expires_at: 9999999999,
            fa_info: { step: 26052 },
          }),
        },
      ]);
      const res = await api.login("a@b.c", "pw");
      expect(res.code).toBe(26052);
      // provisional token stored so sendVerifyCode can be sent AUTHENTICATED
      expect((api as any).authToken).toBe("provisional");
    });

    it("login body carries login_id:'' (no biometric get_login_id) — decompiled flow", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 200, body: encReply({ auth_token: "t", user_id: "u", token_expires_at: 9999999999 }) },
      ]);
      await api.login("a@b.c", "pw");
      const body = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(body.login_id).toBe("");
      expect(body.email).toBe("a@b.c");
      expect(body).toHaveProperty("password");
      expect(body.client_secret_info).toHaveProperty("public_key");
    });

    it("completes login with a verify code and stores the final token + expiry", async () => {
      const { api } = await makeApi([
        { statusCode: 200, body: encReply({ auth_token: "FINAL", user_id: "u9", token_expires_at: 9999999999 }) },
      ]);
      const res = await api.login("a@b.c", "pw", "123456");
      expect(res.code).toBe(0);
      expect(api.hasValidSession()).toBe(true);
      expect((api as any).authToken).toBe("FINAL");
    });

    it("returns 100032 (captcha required) without storing a token", async () => {
      const { api } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 100032, msg: "captcha required" }) },
      ]);
      const res = await api.login("a@b.c", "pw");
      expect(res.code).toBe(100032);
      expect(api.hasValidSession()).toBe(false);
    });

    it("returns 100033 (captcha incorrect)", async () => {
      const { api } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 100033, msg: "wrong captcha" }) },
      ]);
      const res = await api.login("a@b.c", "pw", undefined, { captchaId: "cid", answer: "WRONG" });
      expect(res.code).toBe(100033);
    });

    it("login body carries the captcha answer + captcha_id when provided", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 200, body: encReply({ auth_token: "t", user_id: "u", token_expires_at: 9999999999 }) },
      ]);
      await api.login("a@b.c", "pw", undefined, { captchaId: "CID7", answer: "AB12" });
      const body = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(body.captcha_id).toBe("CID7");
      expect(body.answer).toBe("AB12");
    });
  });

  describe("getMqttConnectConfig", () => {
    it("assembles the AWS IoT config with the mandatory clientId format and topics", async () => {
      const api = new MegaHTTPApi({ ab: "fr", osType: "android", minRequestIntervalMs: 0 });
      jest.spyOn(api, "getUserMqttInfo").mockResolvedValue({
        endpoint_addr: "aiot-mqtt-eu.anker.com",
        certificate_pem: "CERT",
        private_key: "KEY",
        aws_root_ca1_pem: "CA",
        thing_name: "uid123-eufy_mega",
        certificate_id: "cid",
        user_id: "uid123",
        app_name: "eufy_mega",
      });

      const cfg = await api.getMqttConnectConfig();
      expect(cfg.endpoint).toBe("aiot-mqtt-eu.anker.com");
      expect(cfg.port).toBe(8883);
      // android-{app_name}-{user_id}-{openudid} — openudid is the api's stable 32-hex id.
      expect(cfg.clientId).toMatch(/^android-eufy_mega-uid123-[0-9a-f]{32}$/);
      expect(cfg.thingName).toBe("uid123-eufy_mega");
      expect(cfg.certificatePem).toBe("CERT");
      expect(cfg.privateKey).toBe("KEY");
      expect(cfg.awsRootCaPem).toBe("CA");
      expect(cfg.topics).toEqual({
        subCmd: "cmd/eufy_security/PN/SN/res",
        stateInfo: "synq/eufy_life/PN/SN/state_info",
        pubCmd: "cmd/eufy_security/PN/SN/req",
      });
    });
  });

  describe("native inventory schemas", () => {
    beforeEach(() => {
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockImplementation(async function (
        this: MegaHTTPApi,
        host: string
      ) {
        const id = fakeIdentity();
        (this as any).identities.set(host, id);
        return id;
      });
    });

    it("uses the official house_id/categories/add_pns body and returns only redacted aggregates", async () => {
      const response = megaEncryptBody(
        JSON.stringify({
          devices: [
            {
              device_model: "T87A0",
              category: "smart_display",
              device_name: "must not leak",
              device_sn: "must not leak",
              local_ip: "192.0.2.1",
              params: [
                { param_type: 101, param_value: "secret" },
                { param_type: 102, param_value: "secret" },
              ],
            },
            { device_model: "T9000", category: "eufy_security", params: [{ param_type: 101 }] },
          ],
          groups: [{}],
        }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);
      api.setAuth("t", "u");

      const summary = await api.getHouseInventorySummary({
        house_id: "house-1",
        categories: ["eufy_security"],
        add_pns: ["T87A0"],
      });

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ house_id: "house-1", categories: ["eufy_security"], add_pns: ["T87A0"] });
      expect(requests.at(-1)!.url).toContain("/app/house/get_devs_list");
      expect(summary).toEqual({
        deviceCount: 2,
        groupCount: 1,
        models: { T87A0: 1, T9000: 1 },
        categories: { smart_display: 1, eufy_security: 1 },
        parameters: {
          total: 3,
          minPerDevice: 1,
          maxPerDevice: 2,
          types: ["101", "102"],
          knownTypes: [],
          classifiedTypes: [],
          unknownTypes: ["101", "102"],
        },
      });
      expect(JSON.stringify(summary)).not.toContain("must not leak");
      expect(JSON.stringify(summary)).not.toContain("192.0.2.1");
      expect(JSON.stringify(summary)).not.toContain("secret");
    });

    it("defaults every official inventory filter instead of sending legacy pagination fields", async () => {
      const response = megaEncryptBody(
        JSON.stringify({ devices: [], groups: [] }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      await api.getDevsListDecrypted();

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ house_id: "", categories: [], add_pns: [] });
      expect(sent).not.toHaveProperty("device_sn");
      expect(sent).not.toHaveProperty("num");
      expect(sent).not.toHaveProperty("orderby");
    });

    it("requests the product data-point catalog with the decompiled {code} body", async () => {
      const response = megaEncryptBody(
        JSON.stringify({ data_point_list: [] }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      await api.getProductDataPointsDecrypted("T87A0");

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ code: "T87A0" });
      expect(requests.at(-1)!.url).toContain("/app/things/get_product_data_point");
    });

    it("uses the official Mega device-relation attribute 7 schema", async () => {
      const response = megaEncryptBody(JSON.stringify({ devices: [] }), sharedKeyToAesKey(fakeIdentity().sharedKey));
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      await api.getDeviceRelationsDecrypted();

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ house_id: "", attribute: 7 });
      expect(requests.at(-1)!.url).toContain("/app/devicerelation/get_device_list");
      expect(requests.at(-1)!.headers).toMatchObject({ category: "eufy_home" });
    });

    it("requests rich device descriptors with the official attribute 7 schema", async () => {
      const response = megaEncryptBody(JSON.stringify({ devices: [] }), sharedKeyToAesKey(fakeIdentity().sharedKey));
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      await api.getDeviceDetailsDecrypted();

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ house_id: "", attribute: 7 });
      expect(requests.at(-1)!.url).toContain("/app/devicerelation/get_devices_info");
    });

    it("adds the Guest device relation category without changing the descriptor body", async () => {
      const data = megaEncryptBody(JSON.stringify({ devices: [] }), sharedKeyToAesKey(fakeIdentity().sharedKey));
      const reply = { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data }) };
      const { api, requests } = await makeApi([reply, reply]);

      await api.getDeviceDetailsDecrypted();
      await api.getDeviceDetailsDecrypted("", 7, "eufy_home");

      const [defaultRequest, guestRequest] = requests.filter(request =>
        request.url.includes("/app/devicerelation/get_devices_info"));
      expect(defaultRequest.headers).not.toHaveProperty("category");
      expect(guestRequest.headers).toMatchObject({ category: "eufy_home" });
      const body = (request: typeof defaultRequest) =>
        JSON.parse(megaDecrypt(request.body!, fakeIdentity().sharedKey));
      expect(body(guestRequest)).toEqual({ house_id: "", attribute: 7 });
      expect(body(guestRequest)).toEqual(body(defaultRequest));
    });

    it("retains numeric HTTP and vendor metadata on a device descriptor error", async () => {
      const { api, requests } = await makeApi([
        { statusCode: 401, body: JSON.stringify({ code: 10017, msg: "synthetic refusal", data: null }) },
      ]);

      await expect(api.getDeviceDetailsDecrypted()).rejects.toMatchObject({
        vendorCode: 10017, httpStatus: 401, requestStage: "endpoint",
      });
      expect(requests.filter(request => request.url.includes("/app/devicerelation/get_devices_info"))).toHaveLength(1);
    });

    it("routes cloud diagnostics to separate documented inventory endpoints on the existing session", async () => {
      const descriptor = { code: 0, data: { devices: [] } };
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, data: [] }) },
        { statusCode: 200, body: JSON.stringify(descriptor) },
        { statusCode: 200, body: JSON.stringify({ code: 0, data: [] }) },
        { statusCode: 200, body: JSON.stringify(descriptor) },
      ]);
      api.setAuth("synthetic-token", "synthetic-user");
      (api as any).tokenExpiresAt = Date.now() / 1000 + 3600;

      expect(await api.queryHomeBaseCloudInventory("hub_inventory", "", false)).toEqual([]);
      await api.queryHomeBaseCloudInventory("device_descriptor", "synthetic-home", false);
      expect(await api.queryHomeBaseCloudInventory("guest_camera_inventory", "", false)).toEqual([]);
      await api.queryHomeBaseCloudInventory("device_descriptor", "synthetic-home", true);

      expect(requests).toHaveLength(4);
      expect(requests[0].url).toBe("https://security-app-eu.eufylife.com/v3/app/get_hub_list");
      expect(requests[0].headers).toMatchObject({ category: "eufy_security", "app-tab": "eufy_security" });
      expect(requests[1].url).toContain("/app/devicerelation/get_devices_info");
      expect(requests[1].headers).not.toHaveProperty("category");
      expect(requests[2].url).toBe("https://security-app-eu.eufylife.com/v3/app/get_devs_list");
      expect(requests[2].headers).toMatchObject({ category: "eufy_security", "app-tab": "eufy_security" });
      expect(requests[3].headers.category).toBe("eufy_home");
      expect(requests.every(request => request.headers.authorization === "synthetic-token")).toBe(true);
    });

    it("does not fetch inventory or start a login when the current session is missing", async () => {
      const { api, gotStub } = await makeApi([]);
      await expect(api.queryHomeBaseCloudInventory("hub_inventory", "", false)).rejects.toThrow("active session");
      expect(gotStub).not.toHaveBeenCalled();
    });

    it("queries batch ROM metadata without invoking an upgrade", async () => {
      const response = megaEncryptBody(
        JSON.stringify({ rom_versions: [] }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      await api.getRomVersionsDecrypted([{ device_type: "T9000_ota", device_sn: "station", category: "eufy_home" }]);

      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({
        get_roms_param: [{ device_type: "T9000_ota", device_sn: "station", category: "eufy_home" }],
      });
      expect(requests.at(-1)!.url).toContain("/app/ota/get_rom_versions");
    });

    it("queries one ROM using the model_ota device type without invoking an upgrade", async () => {
      const response = megaEncryptBody(
        JSON.stringify({ rom_version_name: "v1" }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: response }) },
      ]);

      api.setAuth("token", "owner");
      const result = await api.getRomVersionDecrypted({
        device_type: "T87A0_ota",
        device_sn: "display",
        category: "eufy_home",
      });

      expect(result).toEqual({
        outcome: "accepted", httpStatus: 200, vendorCode: 0, data: { rom_version_name: "v1" },
        envelopeFields: { "$": ["object"], "$.code": ["number"], "$.msg": ["string"], "$.data": ["string"] },
      });
      const sent = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sent).toEqual({ device_type: "T87A0_ota", device_sn: "display", category: "eufy_home" });
      expect(requests.at(-1)!.url).toContain("/app/ota/get_rom_version");
    });
  });

  describe("targeted ROM outcome", () => {
    beforeEach(() => {
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockResolvedValue(fakeIdentity());
    });

    const display = { device_type: "T87A0_ota", device_sn: "display", category: "eufy_home" };

    it.each([
      [200, { code: 0, data: { rom_versions: [] } }, { outcome: "accepted", httpStatus: 200, vendorCode: 0, data: { rom_versions: [] }, envelopeFields: { "$": ["object"], "$.code": ["number"], "$.data": ["object"] } }],
      [200, { code: 10000, msg: "private response text" }, { outcome: "vendor_error", httpStatus: 200, vendorCode: 10000 }],
      [503, { code: 12345, msg: "private response text" }, { outcome: "http_error", httpStatus: 503, vendorCode: 12345 }],
      [200, { data: null }, { outcome: "invalid_reply", httpStatus: 200 }],
      [200, { code: 0, data: "not-an-encrypted-envelope" }, { outcome: "decode_error", httpStatus: 200, vendorCode: 0 }],
    ])("retains the outcome and numeric status for HTTP %d", async (statusCode, body, expected) => {
      const { api } = await makeApi([{ statusCode, body: JSON.stringify(body) }]);
      api.setAuth("token", "owner");
      expect(await api.getRomVersionDecrypted(display)).toEqual(expected);
    });

    it("distinguishes a success reply with no data from a recognized top-level record wrapper", async () => {
      const { api } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "private" }) },
        { statusCode: 200, body: JSON.stringify({ code: 0, result: { rom_versions: [] } }) },
      ]);
      api.setAuth("token", "owner");
      expect(await api.getRomVersionDecrypted(display)).toMatchObject({
        outcome: "accepted", data: undefined,
        envelopeFields: { "$": ["object"], "$.code": ["number"], "$.msg": ["string"] },
      });
      expect(await api.getRomVersionDecrypted(display)).toMatchObject({
        outcome: "accepted", data: { result: { rom_versions: [] } },
      });
    });

    it("records the HTTP status of a non-JSON error page", async () => {
      const { api } = await makeApi([{ statusCode: 502, body: "private error page" }]);
      api.setAuth("token", "owner");
      expect(await api.getRomVersionDecrypted(display)).toEqual({ outcome: "http_error", httpStatus: 502 });
    });
  });

  describe("generateCaptcha", () => {
    beforeEach(() => {
      jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockImplementation(async function (
        this: MegaHTTPApi,
        host: string
      ) {
        const id = fakeIdentity();
        (this as any).identities.set(host, id);
        return id;
      });
    });

    it("posts {captcha_type, biz_type} and returns the decrypted {captcha_id, item}", async () => {
      const encrypted = megaEncryptBody(
        JSON.stringify({ captcha_id: "CID", item: "data:image/png;base64,AAAA" }),
        sharedKeyToAesKey(fakeIdentity().sharedKey)
      );
      const { api, requests } = await makeApi([
        { statusCode: 200, body: JSON.stringify({ code: 0, msg: "ok", data: encrypted }) },
      ]);
      api.setAuth("t", "u");

      const c = await api.generateCaptcha();
      expect(c.captcha_id).toBe("CID");
      expect(c.item).toContain("base64");

      expect(requests.at(-1)!.url).toContain("/passport/generate/captcha");
      const sentBody = JSON.parse(megaDecrypt(requests.at(-1)!.body!, fakeIdentity().sharedKey));
      expect(sentBody).toEqual({ captcha_type: "PIC", biz_type: 0 });
    });
  });
});

// Local decrypt helper (mirror of megaDecryptBody) to keep the test self-contained.
import { megaDecryptBody } from "../megaCrypto";
function megaDecrypt(b64: string, sharedKeyHex: string): string {
  return megaDecryptBody(b64, sharedKeyToAesKey(sharedKeyHex));
}


describe("app-aligned product descriptions", () => {
  beforeEach(() => jest.spyOn(MegaHTTPApi.prototype, "keyExchange").mockResolvedValue(fakeIdentity()));
  afterEach(() => jest.restoreAllMocks());

  it("sends the app fields and retains only descriptions for the requested products", async () => {
    const value = { things_list: [{ profile: { product_code: "T8400" }, properties: [{ identifier: "nightvision_type" }] }, { profile: { product_code: "unrequested" } }] };
    const { api, requests } = await makeApi([{ statusCode: 200, body: JSON.stringify({ code: 0, data: megaEncryptBody(JSON.stringify(value), sharedKeyToAesKey(fakeIdentity().sharedKey)) }) }]);
    expect(await api.getThingsListDecrypted(["T8400"])).toEqual({ things_list: [value.things_list[0]] });
    expect(requests[0].headers["x-accept-encoding"]).toBe("gzip");
    expect(JSON.parse(megaDecrypt(requests[0].body!, fakeIdentity().sharedKey))).toEqual({ product_codes: ["T8400"], code_time_map: {}, rn_bundle_version: "9.9.9.9", use_network_version: true });
    await expect(api.getThingsListDecrypted(["../unsafe"])).rejects.toThrow("Invalid");
    expect(requests).toHaveLength(1);
  });

  it.each([403, 463])("rekeys a signed %s refusal once and recomputes its signature", async code => {
    const { api, requests } = await makeApi([{ statusCode: 200, body: JSON.stringify({ code }) }, { statusCode: 200, body: JSON.stringify({ code: 0, data: { things_list: [] } }) }]);
    await expect(api.getThingsListDecrypted(["T8400"])).resolves.toEqual({ things_list: [] });
    expect(requests).toHaveLength(2);
    expect(requests[0].headers["x-request-once"]).not.toEqual(requests[1].headers["x-request-once"]);
  });

  it("splits a timed-out batch, keeps valid replies and retains them on a later outage", async () => {
    const { api } = await makeApi([]);
    const request = jest.spyOn(api as any, "callWithIdentity").mockImplementation(async (...args: unknown[]) => {
      const codes = (args[2] as { product_codes: string[] }).product_codes;
      if (codes.length > 1) { const e = new Error("timeout"); e.name = "TimeoutError"; throw e; }
      if (codes[0] === "T8410") throw new Error("offline");
      return { identity: fakeIdentity(), result: { code: 0, data: { things_list: [{ profile: { product_code: codes[0] } }] } } };
    });
    expect(await api.getThingsListDecrypted(["T8400", "T8410"])).toEqual({ things_list: [{ profile: { product_code: "T8400" } }] });
    expect(request).toHaveBeenCalledTimes(3);
    request.mockRejectedValue(new Error("offline"));
    expect(await api.getThingsListDecrypted(["T8400"])).toEqual({ things_list: [{ profile: { product_code: "T8400" } }] });
    api.setAuth("new-account-session", "another-user");
    await expect(api.getThingsListDecrypted(["T8400"])).rejects.toThrow("offline");
  });

  it("does not split permission refusals or loop on repeated key refusals", async () => {
    const { api, requests } = await makeApi([{ statusCode: 200, body: JSON.stringify({ code: 20004 }) }]);
    await expect(api.getThingsListDecrypted(["T8400", "T8410"])).rejects.toThrow("20004");
    expect(requests).toHaveLength(1);
    const other = await makeApi([{ statusCode: 200, body: JSON.stringify({ code: 463 }) }, { statusCode: 200, body: JSON.stringify({ code: 463 }) }]);
    await expect(other.api.getThingsListDecrypted(["T8400"])).rejects.toThrow("463");
    expect(other.requests).toHaveLength(2);
  });
});


it("decrypts gzipped app replies and rejects decompression bombs", () => {
  const key = sharedKeyToAesKey(fakeIdentity().sharedKey);
  const encrypt = (plain: Buffer) => {
    const iv = Buffer.alloc(16, 1), cipher = createCipheriv("aes-128-cbc", key, iv);
    return Buffer.concat([iv, cipher.update(plain), cipher.final()]).toString("base64");
  };
  expect(megaDecryptBody(encrypt(gzipSync(Buffer.from('{"things_list":[]}'))), key)).toBe('{"things_list":[]}');
  expect(() => megaDecryptBody(encrypt(gzipSync(Buffer.alloc(9 * 1024 * 1024))), key)).toThrow();
});
