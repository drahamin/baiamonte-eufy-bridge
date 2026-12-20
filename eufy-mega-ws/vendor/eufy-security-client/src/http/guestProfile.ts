import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MegaHTTPApi } from "./megaApi";
import type { MegaSession } from "./megaInterfaces";
import { ResponseErrorCode } from "./types";
import { rootMainLogger } from "../logging";

interface GuestOptions {
  username: string;
  password: string;
  country: string;
  camera: string;
  code?: string;
}

interface GuestState {
  binding: string;
  status: "ready" | "verification_required" | "authentication_failed";
  session?: MegaSession;
  submittedCode?: string;
}

const digest = (fields: string[]): string =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export function guestOptions(value: unknown, primaryUsername: string): GuestOptions | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Record<string, unknown>;
  if (row.guest_profile_enabled !== true) return undefined;
  const username = typeof row.guest_username === "string" ? row.guest_username.trim().toLowerCase() : "";
  const password = typeof row.guest_password === "string" ? row.guest_password : "";
  const country = typeof row.guest_country === "string" ? row.guest_country.trim().toUpperCase() : "";
  const camera = typeof row.guest_camera_name === "string" ? row.guest_camera_name.trim().toLowerCase() : "";
  const code = row.guest_verification_code;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username) || username.length > 254 ||
      username === primaryUsername.trim().toLowerCase() || !password || password.length > 512 ||
      !/^[A-Z]{2}$/.test(country) || !camera || camera.length > 80 ||
      (code !== undefined && code !== "" && (typeof code !== "string" || !/^\d{6}$/.test(code)))) return undefined;
  return { username, password, country, camera, ...(typeof code === "string" && code ? { code } : {}) };
}

export interface GuestPushProbeOptions {
  binding: string;
  minutes: number;
  continuous?: true;
  claimSavedDownload?: () => Promise<boolean>;
  archiveSavedMedia?: true;
  /** Account label sent to the HomeBase with the saved-download command. Absent means the Guest's own member id. */
  savedDownloadAccount?: "selector";
}

export interface GuestCatalogMinute {
  startDate: string;
  endDate: string;
  targetMinute: number;
  stationOffset?: string;
}

export function parseGuestCatalogMinute(value: unknown): GuestCatalogMinute | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined;
  const day = value.slice(0, 10);
  const midnight = Date.parse(day + "T00:00:00Z");
  const targetMinute = Date.parse(value);
  if (!Number.isFinite(midnight) || !Number.isFinite(targetMinute) ||
      new Date(midnight).toISOString().slice(0, 10) !== day || value.slice(11, 13) > "23") return undefined;
  const end = new Date(midnight + 86_400_000).toISOString().slice(0, 10);
  return { startDate: day.replace(/-/g, ""), endDate: end.replace(/-/g, ""), targetMinute, stationOffset: value.slice(16) };
}

interface GuestProfileSession {
  client: MegaHTTPApi;
  camera: string;
  savedPushProbe?: GuestPushProbeOptions;
  catalogMinute?: GuestCatalogMinute;
  classicVideoProbe?: true;
  regionalHistoryProbe?: true;
  expectedS380Name?: string;
}

/** The optional Guest account has its own session and login challenge. */
export class GuestDiscoveryProfile {
  private pending?: Promise<GuestProfileSession | undefined>;

  constructor(
    private readonly optionsPath: string,
    private readonly persistentDir: string,
    private readonly primaryUsername: string,
  ) {}

  public getClient(): Promise<GuestProfileSession | undefined> {
    this.pending ??= this.connect().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async connect(): Promise<GuestProfileSession | undefined> {
    const stateFile = path.join(this.persistentDir, "guest-discovery-session.json");
    const status = (value: string): void => rootMainLogger.info("Separate Guest discovery profile", { status: value });
    const save = async (state: GuestState): Promise<void> => {
      const staging = stateFile + ".new";
      await fs.writeFile(staging, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(staging, stateFile);
    };
    try {
      const raw = JSON.parse(await fs.readFile(this.optionsPath, "utf8")) as Record<string, unknown>;
      if (raw.guest_profile_enabled !== true) {
        await fs.rm(stateFile, { force: true });
        return undefined;
      }
      const options = guestOptions(raw, this.primaryUsername);
      if (!options) { status("configuration_invalid"); return undefined; }
      const binding = digest([options.username, options.password, options.country, options.camera]);
      const stored = await fs.readFile(stateFile, "utf8").then(
        data => JSON.parse(data) as GuestState,
        () => undefined,
      );
      const state = stored?.binding === binding ? stored : undefined;
      const submittedCode = options.code ? digest([binding, options.code]) : undefined;
      if (state?.status === "authentication_failed" ||
          (state?.status === "verification_required" && (!submittedCode || submittedCode === state.submittedCode))) {
        status(state.status);
        return undefined;
      }

      const mega = new MegaHTTPApi({ ab: options.country });
      await mega.init();
      const ready: GuestProfileSession = { client: mega, camera: options.camera };
      const expectedS380Name = raw.guest_expected_s380_name;
      if (typeof expectedS380Name === "string" && expectedS380Name.trim() && expectedS380Name.length <= 128) {
        ready.expectedS380Name = expectedS380Name.trim();
      }
      if (raw.guest_saved_push_probe === true) {
        const minutes = raw.guest_saved_push_probe_minutes ?? 10;
        if (typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes >= 10 && minutes <= 960) {
          ready.savedPushProbe = {
            binding, minutes,
            ...(raw.guest_saved_push_continuous === true ? { continuous: true } : {}),
          };
        }
      }
      if (state?.session) mega.restoreSession(state.session);
      const catalogConfigured = typeof raw.guest_s380_date_catalog_minute === "string" &&
        raw.guest_s380_date_catalog_minute !== "";
      const restored = state?.status === "ready" && mega.hasValidSession();
      if (raw.guest_s380_saved_media_archive === true) {
        if (!restored || !ready.savedPushProbe?.continuous || catalogConfigured || raw.debug === true ||
            raw.guest_classic_video_probe === true || raw.guest_regional_history_probe === true) {
          status("saved_download_requires_existing_guest_listener");
          return undefined;
        }
        ready.savedPushProbe.archiveSavedMedia = true;
      } else if (raw.guest_s380_saved_download_probe === true) {
        if (!restored || !ready.savedPushProbe || catalogConfigured || raw.debug === true ||
            raw.guest_classic_video_probe === true || raw.guest_regional_history_probe === true) {
          status("saved_download_requires_existing_guest_listener");
          return undefined;
        }
        const claimFile = path.join(this.persistentDir, `guest-s380-saved-download-${binding}.used`);
        ready.savedPushProbe.claimSavedDownload = async () => {
          try {
            await fs.writeFile(claimFile, "", { mode: 0o600, flag: "wx" });
            return true;
          } catch {
            return false;
          }
        };
      }
      if (raw.guest_saved_download_account === "selector" && ready.savedPushProbe &&
          (ready.savedPushProbe.archiveSavedMedia || ready.savedPushProbe.claimSavedDownload)) {
        ready.savedPushProbe.savedDownloadAccount = "selector";
      }
      if (raw.guest_regional_history_probe === true) {
        if (!restored || catalogConfigured || ready.savedPushProbe || raw.guest_classic_video_probe === true) {
          status("regional_history_probe_unavailable");
          return undefined;
        }
        return { ...ready, regionalHistoryProbe: true };
      }
      if (raw.guest_classic_video_probe === true) {
        if (!restored || catalogConfigured || ready.savedPushProbe) {
          status("classic_video_probe_unavailable");
          return undefined;
        }
        return { ...ready, classicVideoProbe: true };
      }
      if (catalogConfigured) {
        if (!restored) { status("catalog_requires_existing_session"); return undefined; }
        ready.catalogMinute = parseGuestCatalogMinute(raw.guest_s380_date_catalog_minute);
        if (!ready.catalogMinute) status("catalog_minute_invalid");
      }
      if (restored) return ready;
      if (state?.status !== "verification_required") {
        await mega.estimateDomain();
        await mega.keyExchange(mega.clusterHost("openapi"));
      }
      const login = await mega.login(options.username, options.password,
        state?.status === "verification_required" ? options.code : undefined);
      if (login.code === ResponseErrorCode.CODE_NEED_VERIFY_CODE) {
        if (state?.status !== "verification_required") await mega.sendVerifyCode();
        await save({ binding, status: "verification_required", session: mega.exportSession(), submittedCode });
        status("verification_required");
        return undefined;
      }
      if (login.code !== 0 || !mega.hasValidSession()) {
        await save({ binding, status: "authentication_failed" });
        status("authentication_failed");
        return undefined;
      }
      await save({ binding, status: "ready", session: mega.exportSession() });
      status("ready");
      return ready;
    } catch {
      status("unavailable");
      return undefined;
    }
  }
}
