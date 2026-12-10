import { zstdDecompressSync } from "node:zlib";
import { isIP } from "node:net";
export function nativeInputs(c, user, appId) {
  const n = c.nativeRtc;
  if (
    !n ||
    !/^T9000[A-Za-z0-9]+$/.test(c.stationSn) ||
    !user ||
    typeof appId !== "string" ||
    !appId ||
    appId.length > 128 ||
    /[\s\0]/.test(appId) ||
    typeof n.p2p_did !== "string" ||
    typeof n.p2p_license !== "string" ||
    !n.p2p_did ||
    !n.p2p_license
  )
    throw Error("Native route unavailable");
  const hosts = (
    Array.isArray(n.signaling_servers) ? n.signaling_servers : []
  ).map((s) => {
    try {
      const u = new URL(String(s).includes("://") ? s : `https://${s}`);
      return u.username || u.password ? "" : u.hostname;
    } catch {
      return "";
    }
  });
  const host = hosts.find((s) => isIP(s) === 4),
    domain = hosts.find((s) => /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(s));
  if (!host) throw Error("Native signalling host unavailable");
  return {
    sn: c.stationSn,
    did: n.p2p_did,
    lic: n.p2p_license,
    host,
    domain,
    userId: user,
    appId,
  };
}
export function readOnlyQuery(cmd, body) {
  if (cmd !== 1350) return false;
  let p;
  try {
    p = JSON.parse(body.toString().replace(/\0+$/, ""));
  } catch {
    return false;
  }
  if (p.cmd === 1306)
    return (
      [10000, 10011, 10066].includes(p.payload?.cmd) &&
      [
        "person_basic_info",
        "history_record_info",
        "event_person_list",
      ].includes(p.payload?.table)
    );
  if (
    p.cmd !== 1308 ||
    !Array.isArray(p.payload) ||
    !p.payload.length ||
    p.payload.length > 8
  )
    return false;
  return p.payload.every(
    (x) =>
      typeof x?.file === "string" &&
      x.file.length > 0 &&
      x.file.length <= 1024 &&
      !/\.\.|[\\\0\n\r]|:\/\//.test(x.file),
  );
}

export function nativeCommandBody(cmd, body, channel) {
  if (!readOnlyQuery(cmd, body)) throw Error("Unsupported native query");
  return Buffer.from(
    JSON.stringify({
      ...JSON.parse(body.toString().replace(/\0+$/, "")),
      mChannel: channel,
      mValue3: 0,
    }),
  );
}

export function nativeReply(head, body) {
  const max = 16 * 1024 * 1024;
  if (
    head.length !== 16 ||
    head.toString("ascii", 0, 4) !== "XZYH" ||
    body.length > max - 16
  )
    return undefined;
  let value = body;
  try {
    if (value.length >= 4 && value.readUInt32LE(0) === 0xfd2fb528)
      value = zstdDecompressSync(value, { maxOutputLength: max - 16 });
  } catch {
    return undefined;
  }
  if (!value.length) return undefined;
  if (value.length >= 16 && value.toString("ascii", 0, 4) === "XZYH") {
    if (
      value.readUInt16LE(4) !== head.readUInt16LE(4) ||
      value.length !== 16 + value.readUInt32LE(6)
    )
      return undefined;
    return value;
  }
  const h = Buffer.from(head);
  h.writeUInt32LE(value.length, 6);
  return Buffer.concat([h, value]);
}

/** A healthy pipe may queue a large table: write(false) requests backpressure,
 * not termination. Bound queued IPC bytes independently of that signal. */
export function writeWorkerMessage(stream, message, maxBytes = 24 * 1024 * 1024) {
  try {
    const line = JSON.stringify(message) + "\n";
    if (stream.destroyed || stream.writableEnded ||
        Buffer.byteLength(line) + (stream.writableLength || 0) > maxBytes) return false;
    stream.write(line);
    return true;
  } catch { return false; }
}

/** Native PM start and stop from SDK #685's T817L / t9000 bundle wires. */
export function c31MediaCommands(config, now = Date.now) {
  const channel = config.cameraChannel;
  const playerAdmin = config.cameraAdminUserId;
  const commandAccount = config.cameraCommandAccount;
  const nativeStill = config.nativeStill === true && ["T8160", "T8410"].includes(config.cameraModel);
  if ((config.cameraModel !== "T817L" && !nativeStill) || !/^T9000[A-Za-z0-9]+$/.test(config.stationSn) ||
      !Number.isInteger(channel) || channel < 0 || channel > 254 ||
      typeof playerAdmin !== "string" || playerAdmin.length > 128 ||
      typeof commandAccount !== "string" || commandAccount.length > 128) {
    throw new Error("Invalid C31 native live route");
  }
  const packet = (body) => ({ cmd: 1350, channel, flag: 0, body: Buffer.from(JSON.stringify(body)) });
  // SDK #685 uses frame 1410 for T8160, and 1412 for T8410 and T817L.
  const solo = nativeStill && config.cameraModel === "T8160";
  return {
    start: () => packet({
      cmd: 1003, mChannel: channel, account_id: playerAdmin, mValue3: 1003, mValue5: 0,
      ...(solo ? { mValueStrSub: playerAdmin } : {}),
      payload: {
        accountId: playerAdmin, streamtype: 2, camera_type: 0, entrytype: 0, stitch_mode: 1,
        chn_list: [{ cameraType: 0, chn: channel, index: 0, sensor: 0 }],
        view_mode: -1, extValue: 1000, ...(solo ? { station_video_type: 0 } : { cameraType: 0 }), ClientOS: "ANDROID",
        audio_chn: channel, pip_cord: '""', msg_id: 1,
      },
      msg_id: 1, transaction: String(now()),
    }),
    stop: () => packet({
      account_id: commandAccount, cmd: 1004, mChannel: channel, mValue3: 0,
      payload: { channel, transaction: String(now()) },
    }),
  };
}

/** App-native 1700/6030 single step on the authenticated camera channel. */
export function c31MotionCommand(channel, direction) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 254 ||
      !Number.isInteger(direction) || direction < 1 || direction > 4)
    throw new Error("Invalid C31 PTZ step");
  const body = Buffer.from(JSON.stringify({
    commandType: 6030, data: { cmd_type: 1, rotate_type: direction, zoom: 1 },
  }));
  return { body, cmd: 1700, channel };
}


/** Accept only the configured Pro recording's 6001 start/stop on native PRIV1. */
export function nativeRecordingCommand(frame, config, stop) {
  if (config.mode !== "recording" || config.nativeRecording !== true ||
      !Number.isSafeInteger(config.recordId) || config.recordId <= 0 ||
      !Number.isInteger(config.cameraChannel) || config.cameraChannel < 0 || config.cameraChannel > 254 ||
      frame.length < 17 || frame.length > 512 || frame.toString("ascii", 0, 4) !== "XZYH" ||
      frame.readUInt16LE(4) !== 1700 || frame.readUInt32LE(6) !== frame.length - 16 ||
      frame[10] !== 1 || frame[13] !== 0 ||
      frame[12] !== (stop ? config.cameraChannel : 10) || frame[14] !== (stop ? 0 : 10)) {
    throw new Error("Unsupported native stored playback command");
  }
  const command = JSON.parse(frame.subarray(16).toString());
  const data = command?.data;
  if (!data || command.commandType !== 6001 || Object.keys(command).length !== 2 ||
      Object.keys(data).length !== 4 || data.record_id !== config.recordId ||
      data.cmd !== (stop ? 3 : 0) || data.play_speed !== 1 || data.play_type !== 1) {
    throw new Error("Unsupported native stored playback payload");
  }
  return { body: frame.subarray(16), channel: frame[12], flag: frame[14] };
}

/** Classify unexpected native links without forwarding their payloads to the media collector. */
export function nativePlaybackOtherLink(link, data) {
  const kind = link === 2 ? "recording_other_type2" :
    link === 7 ? "recording_other_type7" :
    link === 0x62 || link === 0x63 ? "recording_other_type62_63" : "recording_other_unknown";
  const header = data.length >= 16 && data.toString("ascii", 0, 4) === "XZYH" &&
    [1300, 1302, 1303].includes(data.readUInt16LE(4)) &&
    data.readUInt32LE(6) <= 4 * 1024 * 1024 + 128;
  return { kind, header, large: data.length >= 4096 };
}

/** Reassemble only length-bounded XZYH playback frames from Wrtc link 4. */
export function nativePlaybackFrames(emit) {
  const maxFrame = 4 * 1024 * 1024 + 144;
  let pending = Buffer.alloc(0);
  return (fragment) => {
    if (!fragment.length || pending.length + fragment.length > maxFrame) {
      throw new Error("Native playback exceeds its frame budget");
    }
    pending = Buffer.concat([pending, fragment]);
    while (pending.length >= 16) {
      const size = 16 + pending.readUInt32LE(6);
      const cmd = pending.readUInt16LE(4);
      if (pending.toString("ascii", 0, 4) !== "XZYH" || size > maxFrame) {
        throw new Error("Invalid native playback frame");
      }
      if (pending.length < size) return;
      if ([1300, 1302, 1303].includes(cmd)) emit(pending.subarray(0, size));
      pending = pending.subarray(size);
    }
  };
}
