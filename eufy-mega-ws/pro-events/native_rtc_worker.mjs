/** Bounded native worker for evidence, saved playback and the separate opted-in C31 media route. */
import readline from "node:readline";
import { createC31Motion, openC31Media } from "./native_c31_live.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  nativeInputs,
  readOnlyQuery,
  nativeCommandBody,
  nativeRecordingCommand,
  nativePlaybackFrames,
  nativePlaybackOtherLink,
  nativeReply,
  writeWorkerMessage,
} from "./native_rtc_protocol.mjs";
import { RtcSignalClient } from "./native-rtc/transport/rtc/signal-client.js";
import { priv1, kcpMulti } from "./native-rtc/transport/rtc/data-channel.js";
import { decodePortalFrame } from "./portal_frame.cjs";
const counts = {};
const diagnosticKinds = new Set([
  "datagram",
  "kcp_input",
  "kcp_rejected",
  "link_message",
  "link_rejected",
  "bare_wrtc",
  "wrapped_wrtc",
  "frame",
  "ack",
  "notify",
  "auth_rejected",
  "frame_magic_rejected",
  "zstd_frame",
  "ice_peer_rejected",
  "compressed_rejected",
  "candidate_rejected",
  "remote_candidate",
  "ice_datagram",
  "ice_auth_rejected",
  "ice_request",
  "ice_response",
  "turn_dns_failed",
  "turn_failed",
  "turn_allocated",
  "local_host",
  "local_srflx",
  "local_relay",
  "trying",
  "turn_offered",
  "candidate_signalled",
  "ice_role_conflict",
  "ice_role_changed",
  "ice_error",
  "ice_response_mismatch",
  "peer_controlling",
  "peer_controlled",
  "ice_buffer_ready",
  "ice_buffer_short",
  "ice_selected_direct",
  "ice_selected_relay",
  "pm_start_reply",
  "pm_start_accepted",
  "pm_start_rejected",
  "pm_start_zero_video_grace",
  "pm_player_admin_matches_station",
  "pm_player_admin_differs_from_station",
  "pm_player_admin_empty",
  "pm_start_other_reply",
  "pm_video_rtp",
  "pm_video_channel_rejected",
  "pm_video_auth_rejected",


]);
function countDiagnostic(kind) {
  counts[kind] = Math.min(1000000, (counts[kind] || 0) + 1);
}
function report() {
  output({ event: "diagnostics", phase, counts });
}
const MAX = 16 * 1024 * 1024;
let signal,
  channel,
  closeNativeLive,
  nativeMotion,
  nativeMotionPending = false,
  recordingConfig,
  recordingStarted = false,
  recordingAccepted = false,
  recordingStopped = false,
  bufferedPlayback = [],
  bufferedPlaybackBytes = 0,
  initialized = false,
  ready = false,
  pending = 0,
  cacheFile,
  phase = "inputs";
const output = (m) => {
  if (!writeWorkerMessage(process.stdout, m)) finish(1);
};
let closing = false;
function finish(code = 0) {
  if (closing) return;
  closing = true;
  clearInterval(diagnosticTimer);
  clearTimeout(watchdog);
  report();
  process.exitCode = code;
  try {
    closeNativeLive?.();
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
const diagnosticTimer = setInterval(report, 1000);
diagnosticTimer.unref();
let watchdog = setTimeout(() => finish(1), 52000);
watchdog.unref();
function cacheScope(c, host, domain, user) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        c.stationSn,
        user,
        c.nativeRtc.p2p_did,
        host,
        domain,
        c.nativeAppId,
      ]),
    )
    .digest("hex");
}

async function initialize(c) {
  if (initialized) throw Error("Already initialized");
  initialized = true;
  if ((c.mode === "recording") !== (c.nativeRecording === true) ||
      (c.nativeRecording === true && (c.nativeLive || c.nativePtz))) {
    throw Error("Invalid native playback mode");
  }
  // Existing authenticated account only. No new login, push registration, or face matching.
  const state = JSON.parse(fs.readFileSync(c.persistentPath, "utf8"));
  const auth = state.megaApi?.user_id ? state.megaApi : state.httpApi;
  const user = auth?.user_id;
  const opts = nativeInputs(c, user, auth?.openudid);
  // Reuse the same authenticated app identity as the cloud SDK. No new device
  // registration or login is performed by the RTC worker.
  c = { ...c, nativeAppId: opts.appId };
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
      v.schema === 2 &&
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
  report();
  signal.on("token", (token) => {
    try {
      const temp = cacheFile + `.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ schema: 2, scope, token }), {
        mode: 0o600,
      });
      fs.renameSync(temp, cacheFile);
    } catch {}
  });
  signal.on("trying", (_uuid, turn) => {
    counts.trying = (counts.trying || 0) + 1;
    if (turn && typeof turn === "object") counts.turn_offered = 1;
  });
  signal.on("turn", () => { counts.turn_offered = 1; });
  signal.on("fileCandidate", () => { counts.candidate_signalled = (counts.candidate_signalled || 0) + 1; });
  signal.once("login", () => {
    phase = "ice";
    report();
    if (c.mode === "live") {
      // The station uses the same GCM command counter for the active PM
      // media call and its authenticated PRIV1 control channel.
      const counter = { word: 0x01020304 };
      if (c.nativePtz === true) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => finish(1), 142000);
        watchdog.unref();
        const { move, close } = createC31Motion(signal, c, counter, countDiagnostic);
        nativeMotion = move;
        const closeMedia = openC31Media(signal, c, counter, mediaCallbacks());
        closeNativeLive = () => { close(); closeMedia(); };
      } else {
        closeNativeLive = openC31Media(signal, c, counter, mediaCallbacks());
      }
      return;
    }
    function mediaCallbacks() {
      return {
        connected: () => {
          counts.ice_connected = 1;
          phase = "connected";
          report();
          output({ event: "ready" });
        },
        count: (kind) => {
          if (!diagnosticKinds.has(kind) && !["call_answered", "native_live_start", "native_live_video"].includes(kind)) return;
          counts[kind] = Math.min(1000000, (counts[kind] || 0) + 1);
        },
        startResult: (value) => {
          if (!Number.isInteger(value) || Math.abs(value) > 65535) return;
          counts.pm_result_magnitude = Math.abs(value);
          counts.pm_result_negative = Number(value < 0);
        },
        video: (frame) => output({ event: "video", codec: frame.codec, data: frame.data.toString("base64") }),
        fail: () => finish(1),
      };
    }
    if (c.mode === "recording") {
      recordingConfig = c;
      Object.assign(counts, {
        recording_peer_ready: 0,
        recording_link4: 0,
        recording_other_link: 0,
        recording_other_type2: 0,
        recording_other_type7: 0,
        recording_other_type62_63: 0,
        recording_other_unknown: 0,
        recording_other_playback_header: 0,
        recording_other_large: 0,
        recording_media_notify: 0,
        recording_frames_forwardable: 0,
      });
      clearTimeout(watchdog);
      watchdog = setTimeout(() => finish(1), 114000);
      watchdog.unref();
    }
    const version =
      Number(String(c.nativeRtc.main_sw_version || "").replace(/\./g, "")) || 0;
    channel = priv1(signal, {
      sn: c.stationSn,
      version,
      flag: kcpMulti(c.stationSn, c.nativeRtc.webrtc_sdk_version) ? 3 : 0,
      counter: { word: 0x01020304 },
      answered: () => {
        counts.call_answered = 1;
        report();
      },
    });
    channel.on("diagnostic", (kind) => {
      if (diagnosticKinds.has(kind))
        counts[kind] = Math.min(1000000, (counts[kind] || 0) + 1);
    });
    if (recordingConfig) {
      const readPlayback = nativePlaybackFrames((frame) => {
        countDiagnostic("recording_frames_forwardable");
        if (recordingAccepted) {
          output({ event: "frame", link: 4, data: frame.toString("base64") });
        } else {
          bufferedPlaybackBytes += frame.length;
          if (bufferedPlaybackBytes > 2 * 1024 * 1024 || bufferedPlayback.length >= 64) return finish(1);
          bufferedPlayback.push(frame);
        }
      });
      channel.on("link", (link, bytes) => {
        if (!recordingStarted || recordingStopped || closing) return;
        countDiagnostic(link === 4 ? "recording_link4" : "recording_other_link");
        if (link !== 4) {
          const { kind, header, large } = nativePlaybackOtherLink(link, bytes);
          countDiagnostic(kind);
          if (header) countDiagnostic("recording_other_playback_header");
          if (large) countDiagnostic("recording_other_large");
          return;
        }
        try { readPlayback(bytes); }
        catch { finish(1); }
      });
    }
    channel.on("notify", (cmd, body, head) => {
      if (recordingConfig) {
        if (recordingStarted && !recordingStopped && [1300, 1302, 1303].includes(cmd)) {
          countDiagnostic("recording_media_notify");
        }
        return;
      }
      const tag =
        cmd === 1306
          ? "table_reply"
          : cmd === 1308
            ? "image_reply"
            : cmd === 1351
              ? "wrapped_notify"
              : "other_notify";
      counts[tag] = (counts[tag] || 0) + 1;
      if (body.length > MAX - 16) return finish(1);
      const frame = nativeReply(head, body);
      const decoded = frame && decodePortalFrame(frame);
      if (decoded && cmd === 1306) {
        counts.table_forwarded = (counts.table_forwarded || 0) + 1;
      }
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
        counts.ice_connected = 1;
        phase = "connected";
        // ICE permits sending the KCP detect heartbeat. For a stored clip, wait
        // for the station to answer before spending the one playback command.
        if (recordingConfig && !channel.peerResponded) return;
        if (recordingConfig) counts.recording_peer_ready = 1;
        clearInterval(poll);
        ready = true;
        report();
        output({ event: "ready" });
      }
    }, 20);
    poll.unref();
  });
  await signal.start();
}
function storedPlayback(frame) {
  const stop = recordingStarted;
  if (stop && (!recordingAccepted || recordingStopped)) return finish(1);
  const request = nativeRecordingCommand(frame, recordingConfig, stop);
  if (stop) recordingStopped = true;
  else recordingStarted = true;
  void channel.command(1700, request.body, request.channel, request.flag).then((reply) => {
    if (closing || stop) return;
    if (reply.length < 4) return finish(1);
    const header = Buffer.from(frame.subarray(0, 16));
    header.writeUInt32LE(reply.length, 6);
    output({ event: "frame", link: 0, data: Buffer.concat([header, reply]).toString("base64") });
    if (reply.readInt32LE(0) === 0) {
      recordingAccepted = true;
      for (const retained of bufferedPlayback) {
        output({ event: "frame", link: 4, data: retained.toString("base64") });
      }
    }
    bufferedPlayback = [];
    bufferedPlaybackBytes = 0;
  }).catch(() => {
    if (!closing && !stop) finish(1);
  });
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
  if (recordingConfig) {
    try { return storedPlayback(frame); }
    catch { return finish(1); }
  }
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
      if (reply.length >= 4) {
        const result = reply.readInt32LE(0);
        if (result < 0) {
          let name = "query_ack_rejected";
          try {
            const q = JSON.parse(body.toString());
            if (q.payload?.table === "person_basic_info")
              name = "roster_ack_rejected";
            else if (q.cmd === 1308) name = "image_ack_rejected";
          } catch {}
          counts[name] = (counts[name] || 0) + 1;
        } else if (result === 0)
          counts.ack_success = (counts.ack_success || 0) + 1;
      }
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
  else if (m.operation === "ptz" && nativeMotion) {
    if (nativeMotionPending) {
      output({ event: "ptz", status: "busy" });
      return;
    }
    nativeMotionPending = true;
    void nativeMotion(m.direction)
      .then(() => output({ event: "ptz", status: "accepted" }))
      .catch(() => output({ event: "ptz", status: "unconfirmed" }))
      .finally(() => {
        nativeMotionPending = false;
        report();
      });
  }
  else if (m.operation === "send") command(m);
  else if (m.operation === "close") finish();
  else finish(1);
});
input.on("close", () => finish());
