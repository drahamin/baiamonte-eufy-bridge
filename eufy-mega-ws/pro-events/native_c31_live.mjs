/** Native PM profile from SDK #685's T817L / t9000 bundle wires. */
import { RtcCallType } from "./native-rtc/transport/rtc/call.js";
import { cmdGcm } from "./native-rtc/transport/rtc/data-channel.js";
import { pmIce } from "./native-rtc/transport/rtc/ice.js";
import { mediaGcm, RtcPmLiveStream } from "./native-rtc/transport/rtc/pm-live.js";

import { c31MediaCommands } from "./native_rtc_protocol.mjs";

export function openC31Media(signal, config, { count, video, fail }) {
  const commands = c31MediaCommands(config);
  const sn = config.stationSn;
  const version = Number(String(config.nativeRtc.main_sw_version || "").replace(/\./g, "")) || 0;
  const call = signal.call(RtcCallType.PM);
  const agent = pmIce(signal, call, true);
  let startSent = false;
  let disposed = false;
  const stream = new RtcPmLiveStream(agent, {
    call, gcm: mediaGcm(sn, version), cmdGcm: cmdGcm(sn, version),
    counter: { word: 0x01020304 },
    start: commands.start, stop: commands.stop,
  });
  const onAnswer = (id) => { if (id === call.uuid) count("call_answered"); };
  signal.on("answer", onAnswer);
  agent.on("diagnostic", count);
  agent.once("connected", () => {
    startSent = true;
    count("ice_connected");
    count("native_live_start");
  });
  stream.on("error", fail);
  agent.once("close", fail);
  stream.on("video", (frame) => {
    if (frame.data.length > 4 * 1024 * 1024) return fail();
    count("native_live_video");
    video(frame);
  });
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
