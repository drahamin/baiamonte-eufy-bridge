/** Bounded PRIV1 control worker. Native metadata and stored images only; no live start commands. */
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { nativeInputs, readOnlyQuery, nativeCommandBody } from "./native_rtc_protocol.mjs";
import { RtcSignalClient } from "./native-rtc/transport/rtc/signal-client.js";
import { priv1, kcpMulti } from "./native-rtc/transport/rtc/data-channel.js";
import { decodePortalFrame } from "./portal_frame.cjs";
const MAX = 16 * 1024 * 1024;
let signal,
  channel,
  initialized = false,
  ready = false,
  pending = 0,
  cacheFile,
  phase = "inputs";
const output = (m) => {
  if (!process.stdout.write(JSON.stringify(m) + "\n")) finish(1);
};
let closing = false;
function finish(code = 0) {
  if (closing) return;
  closing = true;
  process.exitCode = code;
  try {
    channel?.close();
  } catch {}
  try {
    signal?.close();
  } catch {}
  setTimeout(() => process.exit(code), 100).unref();
  input.close();
}
process.on("SIGTERM", () => finish());
process.on("SIGINT", () => finish());
process.on("uncaughtException", () => {
  output({ event: "failure", phase });
  finish(1);
});
process.on("unhandledRejection", () => {
  output({ event: "failure", phase });
  finish(1);
});
const watchdog = setTimeout(() => finish(1), 52000);
watchdog.unref();
function cacheScope(c, host, domain, user) {
  return createHash("sha256")
    .update(
      JSON.stringify([c.stationSn, user, c.nativeRtc.p2p_did, host, domain]),
    )
    .digest("hex");
}

async function initialize(c) {
  if (initialized) throw Error("Already initialized");
  initialized = true;
  // Existing authenticated account only. No new login, push registration, or face matching.
  const state = JSON.parse(fs.readFileSync(c.persistentPath, "utf8"));
  const user = state.megaApi?.user_id || state.httpApi?.user_id;
  const opts = nativeInputs(c, user);
  const scope = cacheScope(c, opts.host, opts.domain, user);
  const dir = path.join(path.dirname(c.persistentPath), "native-rtc-cache");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  cacheFile = path.join(dir, `${scope}.json`);
  try {
    const v = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const t = v.token,
      now = Date.now() / 1000;
    if (
      v.schema === 1 &&
      v.scope === scope &&
      t &&
      typeof t.aes === "string" &&
      t.aes.length === 16 &&
      typeof t.contactId === "string" &&
      t.contactId.length <= 32 &&
      isIP(t.addr) === 4 &&
      Number.isFinite(t.authTimestamp) &&
      t.authTimestamp <= now + 60 &&
      t.authTimestamp + 82800 > now
    )
      opts.token = t;
  } catch {}
  signal = new RtcSignalClient(opts);
  phase = "login";
  signal.on("token", (token) => {
    try {
      const temp = cacheFile + `.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ schema: 1, scope, token }), {
        mode: 0o600,
      });
      fs.renameSync(temp, cacheFile);
    } catch {}
  });
  signal.once("login", () => {
    phase = "ice";
    const version =
      Number(String(c.nativeRtc.main_sw_version || "").replace(/\./g, "")) || 0;
    channel = priv1(signal, {
      sn: c.stationSn,
      version,
      flag: kcpMulti(c.stationSn, c.nativeRtc.webrtc_sdk_version) ? 3 : 0,
      counter: { word: 0x01020304 },
    });
    channel.on("notify", (cmd, body, head) => {
      if (body.length > MAX - 16) return finish(1);
      const header = Buffer.from(head);
      header.writeUInt32LE(body.length, 6);
      const frame = Buffer.concat([header, body]);
      const decoded = decodePortalFrame(frame);
      if (decoded)
        output({ event: "frame", link: 1, data: decoded.toString("base64") });
    });
    channel.once("close", () => {
      if (!closing) {
        output({ event: "failure", phase: "closed" });
        finish(1);
      }
    });
    const poll = setInterval(() => {
      if (closing) return clearInterval(poll);
      if (channel.connected) {
        clearInterval(poll);
        ready = true;
        phase = "connected";
        output({ event: "ready" });
      }
    }, 20);
    poll.unref();
  });
  await signal.start();
}
function command(m) {
  if (
    !ready ||
    pending >= 8 ||
    typeof m.data !== "string" ||
    m.data.length > MAX * 1.4
  )
    return finish(1);
  const frame = decodePortalFrame(Buffer.from(m.data, "base64"));
  if (!frame) return finish(1);
  const cmd = frame.readUInt16LE(4),
    body = frame.subarray(16);
  // Only the existing evidence/table/image queries are accepted on this transport.
  if (![1306, 1308, 1350].includes(cmd)) return finish(1);
  if (!readOnlyQuery(cmd, body)) return finish(1);
  pending++;
  void channel
    .command(cmd, nativeCommandBody(cmd, body, frame[12]), frame[12], frame[14])
    .then((reply) => {
      if (closing) return;
      const h = Buffer.from(frame.subarray(0, 16));
      h.writeUInt32LE(reply.length, 6);
      output({
        event: "frame",
        link: 0,
        data: Buffer.concat([h, reply]).toString("base64"),
      });
    })
    .catch(() => {
      if (!closing) {
        output({ event: "failure", phase: "command" });
        finish(1);
      }
    })
    .finally(() => pending--);
}
const input = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
input.on("line", (line) => {
  if (line.length > MAX * 1.4) return finish(1);
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return finish(1);
  }
  if (m.operation === "initialize")
    void initialize(m.config).catch(() => {
      output({ event: "failure", phase });
      finish(1);
    });
  else if (m.operation === "send") command(m);
  else if (m.operation === "close") finish();
  else finish(1);
});
input.on("close", () => finish());
