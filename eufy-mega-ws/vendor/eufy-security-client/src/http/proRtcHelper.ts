import { spawn } from "child_process";
import { ensureError } from "../error";
import { rootHTTPLogger } from "../logging";

type ProWorkerFailure =
  | "transport_timeout"
  | "validation_timeout"
  | "response_limit"
  | "worker_start"
  | "worker_exit"
  | "invalid_json"
  | "request_write";

export class ProStoredImageError extends Error {
  constructor(
    public readonly stage: ProWorkerFailure,
    public readonly outcome?: string,
  ) {
    super("HomeBase Pro stored image worker failed");
  }
}

const snapshotSetupCounters = [
  "ice_connected", "peer_connected", "local_candidates", "local_relay_candidates",
  "remote_inline_candidates", "remote_trickle_candidates", "remote_trickle_rejected",
  "selected_local_candidate_type", "selected_remote_candidate_type", "snapshot_relay_only", "snapshot_dtls12_only",
  "offer_full_sdp", "answer_full_sdp", "local_trickle_complete",
  "dtls_connecting", "dtls_connected", "dtls_failed", "dtls_fingerprint_rejected", "sctp_connected",
  "dtls_role_client", "dtls_role_server", "dtls_fatal_alert_read", "dtls_fatal_alert_write",
];
const snapshotCounts = new Set([
  ...snapshotSetupCounters, "signalling_authorized", "relay_granted", "relay_tcp_preferred", "live_dtls12_only", "offer_received", "answer_sent", "ice_connected",
  "command_open", "start_sent", "start_accepted", "start_refused", "media_packets",
  "frames_consumed", "decoded_frames", "stop_sent", "remote_hangup",
  "live_call_acknowledged", "live_resolution_changed", "live_profile_rejected", "live_peer_failed", "live_signalling_closed",
]);

function selectWebRtcCounters(counts: Record<string, unknown>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).filter(([key, count]) =>
    snapshotCounts.has(key) && typeof count === "number" &&
    Number.isInteger(count) && count >= 0 && count <= 1_000_000)) as Record<string, number>;
}

export function proWebLiveDiagnostics(stderr: string): string | undefined {
  const marker = "Pro web live diagnostics: ";
  for (const line of stderr.split("\n").reverse()) {
    const at = line.indexOf(marker);
    if (at < 0) continue;
    try {
      const value = JSON.parse(line.slice(at + marker.length));
      if (value.phase !== "live" || !value.counts || typeof value.counts !== "object") continue;
      const counts = selectWebRtcCounters(value.counts);
      if (Object.keys(counts).length) return JSON.stringify({ phase: "live", counts });
    } catch { /* Ignore incomplete or unrelated worker output. */ }
  }
  return undefined;
}

/** Bounded RTC worker; callers stay busy until stop/DTLS cleanup has exited. */
export function runProRtcHelper(python: string, helper: string, request: Record<string, unknown>): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const processHandle = spawn(python, [helper], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    // Never copy arbitrary worker stderr (which can contain station data) into
    // public errors. Preserve only a bounded enum/numeric diagnostic summary.
    const snapshotAttemptCounters = [
      ...snapshotSetupCounters, "relay_granted", "relay_tcp_preferred", "live_dtls12_only", "offer_received", "answer_sent",
      "command_open", "start_sent",
    ];
    const snapshotMarker = "Pro snapshot diagnostics: ";
    const recordingByteLimits = new Map([
      ["oracle_receiver_bytes_unsent", 100_000_000],
      ["oracle_input_bytes", 1_000_000_000],
      ["oracle_output_bytes", 1_000_000_000],
      ["rtc_non_ptcs_bytes", 1_000_000_000],
    ]);
    const recordingCounters = new Set([
      ...recordingByteLimits.keys(),
      ...[0, 1, 2, 3, 4, 5, 99, "other"].flatMap(link =>
        [1300, 1301, 1302, 1303, 1304, 1306, 1350, 1700, "other", "invalid"].map(command =>
          `oracle_link_${link}_cmd_${command}`)),
      "oracle_timer_errors", "oracle_timer_tick_confirmed",
      "metadata_count_tolerance", "timestamp_max_gap_ms", "recording_peer_ready", "recording_link4", "recording_other_link", "recording_media_notify",
      "recording_frames_forwardable",
      "oracle_input_packets", "oracle_output_frames", "oracle_framing_errors", "oracle_pending_frames",
      "oracle_playback_frames", "oracle_playback_rejected", "rtc_non_ptcs_messages",
      "oracle_playback_cmd_1300", "oracle_playback_cmd_1301", "oracle_playback_cmd_1302",
      "oracle_playback_cmd_1303", "oracle_playback_cmd_other", "oracle_playback_cmd_invalid",
      "oracle_receiver_packets_unsent",
      "oracle_receiver_packets_before_last_playback",
      "recording_other_type2", "recording_other_type7", "recording_other_type62_63",
      "recording_other_unknown", "recording_other_playback_header", "recording_other_large",
    ]);
    const diagnosticSummary = (): string => {
      let result = "";
      let firstWebAttempt: Record<string, unknown> | undefined;
      const previousSnapshotAttempts: Record<string, number>[] = [];
      const savedMilestones = [
        "relay_tcp_preferred", "live_dtls12_only", "offer_received", "answer_sent", "ice_connected", "peer_connected",
        "dtls_connecting", "dtls_connected", "dtls_failed", "dtls_fingerprint_rejected",
        "dtls_role_client", "dtls_role_server", "dtls_fatal_alert_read", "dtls_fatal_alert_write", "recording_gathered_answer", "recording_dtls12_only",
        "sctp_connected", "command_open", "startup_deadline",
        "remote_hangup",
        ...["inline", "trickle"].flatMap(source =>
          ["received", "rejected", "host", "srflx", "prflx", "relay"].map(kind => `remote_${source}_${kind}`)),
      ];
      for (const line of stderr.split("\n")) {
        if (request.mode === "snapshot") {
          const at = line.indexOf(snapshotMarker);
          if (at < 0) continue;
          try {
            const value = JSON.parse(line.slice(at + snapshotMarker.length));
            if (value.phase !== "snapshot") continue;
            const counts = selectWebRtcCounters(value.counts || {});
            for (const [index, attempt] of previousSnapshotAttempts.entries()) {
              const prefix = index === 0 ? "prior" : "alternate";
              for (const key of snapshotAttemptCounters) {
                if (attempt[key] !== undefined) counts[`${prefix}_${key}`] = attempt[key];
              }
            }
            if (previousSnapshotAttempts.length < 2) previousSnapshotAttempts.push(counts);
            result = "; " + snapshotMarker + JSON.stringify({ phase: "snapshot", counts });
          } catch { /* Incomplete or unrelated stderr is not diagnostic evidence. */ }
          continue;
        }
        const marker = request.mode === "recording" ? "Pro recording diagnostics: " : "Native RTC diagnostics: ";
        const at = line.indexOf(marker);
        if (at < 0) continue;
        try {
          const value = JSON.parse(line.slice(at + marker.length));
          if (!["inputs", "login", "ice", "connected", "unknown", "recording"].includes(value.phase)) continue;
          const counts = Object.fromEntries(Object.entries(value.counts || {}).filter(([key, count]) =>
            ((request.mode === "recording" && (recordingCounters.has(key) || savedMilestones.includes(key))) || new Set(["decode_attempted","decoded_frames","decode_error","nal_vps","nal_sps","nal_pps","nal_keyframes","first_pts_ms","pts_absolute","session_error","distinct_frames","expected_frames","expected_duration_ms","observed_span_ms","end_markers","end_flag","end_link","end_channel","ack_error","command_open","signalling_authorized","relay_granted","relay_tcp_preferred","offer_received","answer_sent","media_link","media_version","media_sign","media_codec","media_width","media_height","start_sent","start_accepted","start_refused","stop_sent","media_packets","complete","candidate_rejected","remote_candidate","ice_datagram","ice_auth_rejected","ice_request","ice_response","turn_dns_failed","turn_failed","turn_allocated","local_host","local_srflx","local_relay","trying","turn_offered","candidate_signalled","datagram","kcp_input","kcp_rejected","link_message","link_rejected","bare_wrtc","wrapped_wrtc","frame","ack","notify","auth_rejected","frame_magic_rejected","zstd_frame","ice_peer_rejected","compressed_rejected","call_answered","ice_connected","peer_connected","dtls_connected","dtls_failed","dtls_fingerprint_rejected","sctp_connected","ack_success","query_ack_rejected","roster_ack_rejected","image_ack_rejected","table_reply","image_reply","wrapped_notify","other_notify","table_forwarded","frames_consumed","table_json","transaction_matched","transaction_missing","transaction_unmatched","reply_10000","reply_10011","reply_10066","ice_role_conflict","ice_role_changed","ice_error","ice_response_mismatch","peer_controlling","peer_controlled","ice_buffer_ready","ice_buffer_short"]).has(key)) &&
            typeof count === "number" && Number.isInteger(count) && count >= 0 &&
            count <= (request.mode === "recording" ? recordingByteLimits.get(key) ?? 1_000_000 : 1_000_000)));
          if (request.mode === "recording" && counts.peer_connected !== undefined) {
            if (firstWebAttempt) {
              for (const key of savedMilestones) {
                if (firstWebAttempt[key] !== undefined) counts[`prior_${key}`] = firstWebAttempt[key];
              }
            } else {
              firstWebAttempt = counts;
            }
          }
          result = request.mode === "recording" ? "; Pro recording diagnostics: " + JSON.stringify({phase:value.phase, counts}) : "; Native RTC diagnostics: " + JSON.stringify({phase:value.phase, counts});
        } catch { /* Incomplete or unrelated stderr is not diagnostic evidence. */ }
      }
      return result;
    };
    let settled = false;
    let abort: { error: Error; stage: ProWorkerFailure } | undefined;
    let forceTimeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: (value: unknown) => void, value: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimeout) clearTimeout(forceTimeout);
      callback(value);
    };
    const fail = (stage: ProWorkerFailure, error: Error, summary = ""): void => {
      if (settled) return;
      if (request.mode === "recording") {
        // The summary is reconstructed from allowlisted numeric worker fields.
        // The process error and arbitrary stderr can contain private values.
        rootHTTPLogger.warn("HomeBase Pro recording worker failed", {
          stage,
          ...(summary && { summary }),
        });
      }
      if (request.mode === "image") {
        const outcome = /^\[pro-events\] Pro stored image outcome: (before_request|no_reply|unmatched_reply|invalid_image|image_received)\r?$/m.exec(stderr)?.[1];
        finish(reject, new ProStoredImageError(stage, outcome));
        return;
      }
      finish(reject, error);
    };
    const terminate = (stage: ProWorkerFailure, error: Error): void => {
      if (abort || settled) return;
      abort = { error, stage };
      // Keep the station busy until the child closes, including its stop/DTLS cleanup.
      processHandle.kill("SIGTERM");
      forceTimeout = setTimeout(() => processHandle.kill("SIGKILL"), 2_000);
    };
    const webRecording = request.mode === "recording" && request.nativeRecording !== true;
    let validatingRecording = false;
    let timeout = setTimeout(() => {
      terminate("transport_timeout", new Error("HomeBase Pro helper timed out"));
    }, webRecording ? 158_000 : request.mode === "recording" ? 125_000 : 60_000);
    processHandle.stdout.on("data", (chunk: Buffer) => {
      if (abort || settled) return;
      if (stdout.length + chunk.length > 16 * 1024 * 1024) {
        terminate("response_limit", new Error("HomeBase Pro helper response exceeded 16 MB"));
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
    });
    processHandle.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-16384);
      if (webRecording && !validatingRecording && !abort && !settled &&
          /(?:^|\n)\[pro-events\] Pro recording validation started\r?\n/.test(stderr)) {
        // The helper emits this after releasing the owned RTC session. Give
        // full decode its own bounded budget after collection and cleanup.
        validatingRecording = true;
        clearTimeout(timeout);
        timeout = setTimeout(() => terminate("validation_timeout", new Error("HomeBase Pro recording validation timed out")), 65_000);
      }
    });
    processHandle.on("error", (error) => fail("worker_start", error));
    processHandle.on("close", (code, signal) => {
      if (settled) return;
      if (abort) {
        const summarize = request.mode === "snapshot" || request.mode === "recording";
        const summary = summarize ? diagnosticSummary() : "";
        const error = summarize ? new Error(abort.error.message + summary) : abort.error;
        fail(abort.stage, error, summary);
        return;
      }
      if (code !== 0) {
        const summary = diagnosticSummary();
        const deadline = webRecording && code === 1 && !signal
          ? /^\[pro-events\] Pro recording deadline expired: (transport|validation)\r?$/m.exec(stderr)?.[1]
          : undefined;
        if (deadline === "transport" || deadline === "validation") {
          const stage = deadline === "transport" ? "transport_timeout" : "validation_timeout";
          fail(stage, new Error(`HomeBase Pro recording ${deadline} timed out${summary}`), summary);
          return;
        }
        const exit = signal ? "was terminated" : `exited ${code}`;
        fail("worker_exit", new Error(`HomeBase Pro event helper ${exit}${summary}`), summary);
        return;
      }
      try {
        const value = JSON.parse(stdout.toString("utf8"));
        if (request.mode === "snapshot" && request.cameraModel === "T8173") {
          const summary = diagnosticSummary();
          if (summary) rootHTTPLogger.info("HomeBase Pro T8173 still completed", { summary });
        }
        finish(resolve, value);
      } catch (error) {
        fail("invalid_json", ensureError(error));
      }
    });
    try {
      processHandle.stdin.end(JSON.stringify(request));
    } catch (error) {
      terminate("request_write", ensureError(error));
    }
  });
}
