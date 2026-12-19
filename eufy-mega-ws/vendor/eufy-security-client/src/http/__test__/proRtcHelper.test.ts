import { EventEmitter } from "events";
import { spawn } from "child_process";
import { proWebLiveDiagnostics, runProRtcHelper } from "../proRtcHelper";
import { rootHTTPLogger } from "../../logging";
jest.mock("child_process", () => ({ spawn: jest.fn() }));
function child() {
  const process = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { end: jest.fn() },
    kill: jest.fn(() => true),
  });
  (spawn as jest.Mock).mockReturnValue(process);
  return process;
}
describe("bounded Pro worker lifetime", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  it("does not finish on output until the worker closes its session", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "snapshot" });
    let settled = false;
    result.then(() => {
      settled = true;
    });
    p.stdout.emit("data", Buffer.from('{"data":{"snapshot":{}}}'));
    await Promise.resolve();
    expect(settled).toBe(false);
    p.emit("close", 0);
    await expect(result).resolves.toEqual({ data: { snapshot: {} } });
    expect(jest.getTimerCount()).toBe(0);
  });
  it("keeps the station owned during timeout cleanup and kills a stuck child", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", {});
    let settled = false;
    result.catch(() => {
      settled = true;
    });
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    expect(settled).toBe(false);
    jest.advanceTimersByTime(2_000);
    expect(p.kill).toHaveBeenCalledWith("SIGKILL");
    p.emit("close", null);
    await expect(result).rejects.toThrow("timed out");
    expect(jest.getTimerCount()).toBe(0);
  });
  it("bounds output and waits for teardown before reporting failure", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", {});
    result.catch(() => undefined);
    p.stdout.emit("data", Buffer.alloc(16 * 1024 * 1024 + 1));
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    p.emit("close", 1);
    await expect(result).rejects.toThrow("16 MB");
    expect(jest.getTimerCount()).toBe(0);
  });
  it("reports only allowlisted stored image outcomes and waits for worker exit", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "image" });
    const failure = expect(result).rejects.toMatchObject({
      message: "HomeBase Pro stored image worker failed",
      stage: "worker_exit",
      outcome: "unmatched_reply",
    });
    p.stderr.emit("data", Buffer.from("[pro-events] Pro stored image outcome: /private/owner/path\n"));
    p.stderr.emit("data", Buffer.from("[pro-events] Pro stored image outcome: unmatched_reply\n"));
    p.emit("close", 1);
    await failure;
    expect(jest.getTimerCount()).toBe(0);
  });
  it("logs only fixed failure and sanitized recording diagnostics before WS error serialization", async () => {
    const warn = jest.spyOn(rootHTTPLogger, "warn").mockImplementation(() => undefined);
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow("exited 1");
    p.stderr.emit("data", Buffer.from(
      'Pro recording diagnostics: {"phase":"recording","counts":{"ice_connected":1,"secret":"PRIVATE","record_id":123}}\nraw PRIVATE',
    ));
    p.emit("close", 1);
    await failure;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("HomeBase Pro recording worker failed", {
      stage: "worker_exit",
      summary: '; Pro recording diagnostics: {"phase":"recording","counts":{"ice_connected":1}}',
    });
  });
  it("reports worker launch failure without forwarding a private system error to the log", async () => {
    const warn = jest.spyOn(rootHTTPLogger, "warn").mockImplementation(() => undefined);
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow("PRIVATE");
    p.emit("error", new Error("PRIVATE"));
    p.emit("close", 1);
    await failure;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("HomeBase Pro recording worker failed", { stage: "worker_start" });
  });
  it("keeps the transport deadline if a recording never reaches validation", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow("HomeBase Pro helper timed out");
    jest.advanceTimersByTime(158_000);
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    p.emit("close", 1);
    await failure;
  });
  it.each(["transport", "validation"])("reports a worker-owned %s deadline", async (phase) => {
    const warn = jest.spyOn(rootHTTPLogger, "warn").mockImplementation(() => undefined);
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow(`recording ${phase} timed out`);
    p.stderr.emit("data", Buffer.from(`[pro-events] Pro recording deadline expired: ${phase}\n`));
    p.emit("close", 1, null);
    await failure;
    expect(warn).toHaveBeenCalledWith("HomeBase Pro recording worker failed", { stage: `${phase}_timeout` });
  });
  it("gives recording validation one bounded budget after transport closes", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow("recording validation timed out");
    jest.advanceTimersByTime(157_999);
    p.stderr.emit("data", Buffer.from("[pro-events] Pro recording validation "));
    p.stderr.emit("data", Buffer.from("started\n"));
    jest.advanceTimersByTime(64_999);
    p.stderr.emit("data", Buffer.from("[pro-events] Pro recording validation started\n"));
    expect(p.kill).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    p.emit("close", 1);
    await failure;
  });
  it("keeps the native recording watchdog separate from Web validation", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording", nativeRecording: true });
    const failure = expect(result).rejects.toThrow("HomeBase Pro helper timed out");
    p.stderr.emit("data", Buffer.from("[pro-events] Pro recording validation started\n"));
    jest.advanceTimersByTime(125_000);
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    p.emit("close", 1);
    await failure;
  });
  it("cleans up a broken stdin rather than leaking a waiting worker", async () => {
    const p = child();
    p.stdin.end.mockImplementation(() => {
      throw new Error("stdin closed");
    });
    const result = runProRtcHelper("python", "helper", {});
    result.catch(() => undefined);
    expect(p.kill).toHaveBeenCalledWith("SIGTERM");
    p.emit("close", 1);
    await expect(result).rejects.toThrow("stdin closed");
    expect(jest.getTimerCount()).toBe(0);
  });
  it("retains only known numeric RTC diagnostics from worker failures", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", {});
    const failure = expect(result).rejects.toThrow('"remote_candidate":2');
    p.stderr.emit("data", Buffer.from('[pro-events] Native RTC diagnostics: {"phase":"ice","counts":{"remote_candidate":2,"turn_allocated":1,"secret":"PRIVATE"}}\nsecret PRIVATE'));
    p.emit("close", 1);
    await failure;
    await expect(result).rejects.not.toThrow("PRIVATE");
  });
  it("does not surface arbitrary stderr or forged diagnostic keys", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", {});
    const failure = expect(result).rejects.toThrow("exited 1");
    p.stderr.emit("data", Buffer.from('PRIVATE Native RTC diagnostics: {"phase":"PRIVATE","counts":{"secret":123}}\n'));
    p.emit("close", 1);
    await failure;
    await expect(result).rejects.not.toThrow("PRIVATE");
  });

  it("retains the snapshot connection stage after a timeout without exposing credentials", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "snapshot" });
    const failure = expect(result).rejects.toThrow('"relay_granted":1');
    jest.advanceTimersByTime(60_000);
    const summary = { phase: "snapshot", counts: {
      signalling_authorized: 1, relay_granted: 1, offer_received: 0, start_sent: 0,
      token: "PRIVATE", media_packets: 1.5,
    } };
    p.stderr.emit("data", Buffer.from("Pro snapshot diagnostics: " + JSON.stringify(summary)));
    p.emit("close", 1);
    await failure;
    await expect(result).rejects.toThrow('"start_sent":0');
    await expect(result).rejects.not.toThrow(/PRIVATE|media_packets/);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps candidate counts from both snapshot attempts without accepting forged prior fields", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "snapshot" });
    const marker = "Pro snapshot diagnostics: ";
    const summaries = [
      { ice_connected: 0, local_relay_candidates: 0, remote_trickle_candidates: 2 },
      { ice_connected: 1, local_relay_candidates: 1, cmd_session: "PRIVATE", peer_connected: 0,
        prior_remote_trickle_candidates: 999, remote_inline_candidates: -1 },
    ];
    p.stderr.emit("data", Buffer.from(summaries.map(counts =>
      marker + JSON.stringify({ phase: "snapshot", counts }) + "\n").join("")));
    p.emit("close", 1);
    await expect(result).rejects.toThrow('"prior_remote_trickle_candidates":2');
    await expect(result).rejects.toThrow('"local_relay_candidates":1');
    await expect(result).rejects.toThrow('"ice_connected":1');
    await expect(result).rejects.toThrow('"peer_connected":0');
    await expect(result).rejects.not.toThrow(/PRIVATE|999|remote_inline_candidates/);
  });

  it("logs the nominated pair and conditional DTLS retry on a successful T8173 still", async () => {
    const info = jest.spyOn(rootHTTPLogger, "info").mockImplementation(() => undefined);
    try {
      const p = child();
      const result = runProRtcHelper("python", "helper", { mode: "snapshot", cameraModel: "T8173" });
      const attempts = [
        { snapshot_relay_only: 1, selected_local_candidate_type: 0 },
        { selected_local_candidate_type: 4, dtls_fatal_alert_read: 50, snapshot_dtls12_only: 0 },
        { selected_local_candidate_type: 4, selected_remote_candidate_type: 1,
          snapshot_dtls12_only: 1, candidate_address: "PRIVATE" },
      ];
      p.stderr.emit("data", Buffer.from(attempts.map(counts =>
        "Pro snapshot diagnostics: " + JSON.stringify({ phase: "snapshot", counts }) + "\n").join("")));
      p.stdout.emit("data", Buffer.from('{"data":{"snapshot":{"data":"PRIVATE_IMAGE"}}}'));
      p.emit("close", 0);
      await expect(result).resolves.toEqual({ data: { snapshot: { data: "PRIVATE_IMAGE" } } });
      expect(info).toHaveBeenCalledWith("HomeBase Pro T8173 still completed", {
        summary: expect.stringContaining('"alternate_dtls_fatal_alert_read":50'),
      });
      const encoded = JSON.stringify(info.mock.calls);
      expect(encoded).toContain('selected_local_candidate_type');
      expect(encoded).toContain('selected_remote_candidate_type');
      expect(encoded).not.toMatch(/PRIVATE|candidate_address/);
    } finally {
      info.mockRestore();
    }
  });

  it("preserves bounded playback refusal and media profile diagnostics without private stderr", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const failure = expect(result).rejects.toThrow('"ack_error":120');
    p.stderr.emit("data", Buffer.from('Pro recording diagnostics: {"phase":"recording","counts":{"ack_error":120,"command_open":1,"media_version":9,"media_sign":1,"media_width":1920,"media_height":1080,"recording_link4":0,"recording_other_link":2,"recording_other_type62_63":2,"recording_other_playback_header":0,"recording_media_notify":1,"recording_frames_forwardable":0,"oracle_playback_cmd_1301":218,"oracle_receiver_packets_unsent":2,"oracle_receiver_bytes_unsent":100000000,"oracle_receiver_packets_before_last_playback":1,"oracle_receiver_packet_raw":"PRIVATE","oracle_link_5_cmd_1300":1,"oracle_link_17_cmd_1300":9,"oracle_timer_errors":2,"oracle_timer_tick_confirmed":1,"oracle_timer_error_name":"PRIVATE","oracle_input_bytes":1000000000,"oracle_output_bytes":1000000001,"oracle_playback_cmd_65535":2,"recording_private":52,"secret":"PRIVATE","record_id":123456,"media_codec":-1}}\nPRIVATE'));
    p.emit("close", 1);
    await failure;
    await expect(result).rejects.toThrow('"media_version":9');
    await expect(result).rejects.toThrow('"recording_link4":0');
    await expect(result).rejects.toThrow('"recording_other_link":2');
    await expect(result).rejects.toThrow('"recording_other_type62_63":2');
    await expect(result).rejects.toThrow('"recording_other_playback_header":0');
    await expect(result).rejects.toThrow('"recording_media_notify":1');
    await expect(result).rejects.toThrow('"recording_frames_forwardable":0');
    await expect(result).rejects.toThrow('"oracle_playback_cmd_1301":218');
    await expect(result).rejects.not.toThrow("oracle_playback_cmd_65535");
    await expect(result).rejects.toThrow('"oracle_receiver_packets_unsent":2');
    await expect(result).rejects.toThrow('"oracle_receiver_bytes_unsent":100000000');
    await expect(result).rejects.toThrow('"oracle_receiver_packets_before_last_playback":1');
    await expect(result).rejects.not.toThrow("oracle_receiver_packet_raw");
    await expect(result).rejects.toThrow('"oracle_link_5_cmd_1300":1');
    await expect(result).rejects.toThrow('"oracle_timer_errors":2');
    await expect(result).rejects.toThrow('"oracle_timer_tick_confirmed":1');
    await expect(result).rejects.toThrow('"oracle_input_bytes":1000000000');
    await expect(result).rejects.not.toThrow("oracle_link_17_cmd_1300");
    await expect(result).rejects.not.toThrow("oracle_timer_error_name");
    await expect(result).rejects.not.toThrow("oracle_output_bytes");
    await expect(result).rejects.not.toThrow("recording_private");
    await expect(result).rejects.not.toThrow("PRIVATE");
    await expect(result).rejects.not.toThrow("record_id");
    await expect(result).rejects.not.toThrow("media_codec");
  });

  it("preserves the earlier saved WebRTC failure separately from the retry", async () => {
    const p = child();
    const result = runProRtcHelper("python", "helper", { mode: "recording" });
    const error = expect(result).rejects.toThrow('"prior_ice_connected":0');
    for (const counts of [
      { peer_connected: 0, ice_connected: 0, startup_deadline: 1, private_marker: 12, remote_hangup: 1 },
      { peer_connected: 0, ice_connected: 1, dtls_connecting: 1, startup_deadline: 1, remote_inline_srflx: 2 },
    ]) {
      p.stderr.emit("data", Buffer.from("Pro recording diagnostics: " +
        JSON.stringify({ phase: "recording", counts }) + "\n"));
    }
    p.emit("close", 1);
    await error;
    await expect(result).rejects.toThrow('"ice_connected":1');
    await expect(result).rejects.toThrow('"remote_inline_srflx":2');
    await expect(result).rejects.toThrow('"prior_remote_hangup":1');
    await expect(result).rejects.toThrow('"dtls_connecting":1');
    await expect(result).rejects.toThrow('"prior_startup_deadline":1');
    await expect(result).rejects.not.toThrow("private_marker");
  });

});

it("retains only allowlisted numeric live negotiation evidence", () => {
  const stderr = [
    "PRIVATE unstructured worker text",
    'Pro web live diagnostics: {"phase":"live","counts":{"ice_connected":1,"remote_hangup":1,"start_sent":0,"media_packets":-1,"frames_consumed":1000001,"decoded_frames":"1","live_call_acknowledged":1,"live_resolution_changed":1,"live_profile_rejected":0,"serial":12345}}',
    'Pro web live diagnostics: {"phase":"live","counts":',
  ].join("\n");
  expect(JSON.parse(proWebLiveDiagnostics(stderr) ?? "")).toEqual({
    phase: "live", counts: {
      ice_connected: 1, remote_hangup: 1, start_sent: 0, live_call_acknowledged: 1, live_resolution_changed: 1, live_profile_rejected: 0,
    },
  });
});
