/** Native PM profile from SDK #685's T817L / t9000 bundle wires. */
import { RtcCallType } from "./native-rtc/transport/rtc/call.js";
import { cmdGcm, kcpMulti, priv1 } from "./native-rtc/transport/rtc/data-channel.js";
import { pmIce } from "./native-rtc/transport/rtc/ice.js";
import { mediaGcm, RtcPmLiveStream } from "./native-rtc/transport/rtc/pm-live.js";

import { c31MediaCommands, c31MotionCommand } from "./native_rtc_protocol.mjs";

export function openC31Media(signal, config, counter, { connected, count, startResult, video, fail }) {
  const commands = c31MediaCommands(config);
  const sn = config.stationSn;
  const version = Number(String(config.nativeRtc.main_sw_version || "").replace(/\./g, "")) || 0;
  const call = signal.call(RtcCallType.PM);
  // Start the media command only once the controlling HomeBase nominates the path.
  const agent = pmIce(signal, call, true, true);
  let startSent = false;
  let disposed = false;
  const stream = new RtcPmLiveStream(agent, {
    call, gcm: mediaGcm(sn, version), cmdGcm: cmdGcm(sn, version),
    counter,
    start: commands.start, stop: commands.stop,
    diagnostic: count, startResult,
    waitForKeyframeAfterZeroStart: config.nativePtz === true || config.nativeStill === true,
  });
  const onAnswer = (id) => { if (id === call.uuid) count("call_answered"); };
  signal.on("answer", onAnswer);
  agent.on("diagnostic", count);
  agent.once("connected", () => {
    startSent = true;
    connected();
    count("native_live_start");
  });
  stream.on("error", fail);
  agent.once("close", fail);
  stream.on("video", (frame) => {
    if (frame.data.length > 4 * 1024 * 1024) return fail();
    count("native_live_video");
    video(frame);
  });
  if (config.cameraAdminUserId) count(config.cameraAdminUserId === config.accountId
    ? "pm_player_admin_matches_station" : "pm_player_admin_differs_from_station");
  else count("pm_player_admin_empty");
  stream.start();
  return () => {
    if (disposed) return;
    disposed = true;
    agent.off("close", fail);
    signal.off("answer", onAnswer);
    if (startSent) stream.stop();
    try { agent.close(); } finally { signal.hangup(call.uuid); }
    stream.off("error", fail);
  };
}

/** Send the app's single-step rotate over PRIV1 on the media call's authenticated signal client. */
export function createC31Motion(signal, config, counter, count, openControl = priv1) {
  c31MediaCommands(config); // Validate station and camera binding before opening a control channel.
  const sn = config.stationSn;
  const channel = config.cameraChannel;
  const version = Number(String(config.nativeRtc.main_sw_version || "").replace(/\./g, "")) || 0;
  const closeControl = () => {
    const current = control;
    control = undefined;
    current?.close();
  };
  let control;
  let closed = false;
  return {
    async move(direction) {
      if (closed) throw new Error("C31 native PTZ route is closed");
      const request = c31MotionCommand(channel, direction);
      if (!control) {
        const opened = openControl(signal, {
          sn, version, flag: kcpMulti(sn, config.nativeRtc.webrtc_sdk_version) ? 3 : 0,
          counter, answered: () => count("ptz_control_answered"),
        });
        control = opened;
        opened.once("close", () => {
          if (control === opened) control = undefined;
        });
        count("ptz_control_opened");
      }
      const current = control;
      const deadline = performance.now() + 8000;
      while (control === current && !current.peerResponded && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (control !== current || !current.peerResponded) {
        count(control !== current ? "ptz_control_closed" :
          current.connected ? "ptz_control_no_peer" : "ptz_control_no_ice");
        if (control === current) closeControl();
        throw new Error("C31 native PTZ route did not reach the station");
      }
      count("ptz_control_ready");
      count("ptz_command_sent");
      let reply;
      try {
        reply = await current.command(request.cmd, request.body, request.channel);
      } catch (error) {
        count(control === current ? "ptz_command_unanswered" : "ptz_command_channel_closed");
        if (control === current) closeControl();
        throw error;
      }
      if (reply.length < 4 || reply.readInt32LE(0) !== 0) {
        count(reply.length < 4 ? "ptz_reply_short" : "ptz_reply_rejected");
        closeControl();
        throw new Error("C31 native PTZ reply did not confirm acceptance");
      }
      count("ptz_reply_accepted");
    },
    close() {
      closed = true;
      closeControl();
    },
  };
}
