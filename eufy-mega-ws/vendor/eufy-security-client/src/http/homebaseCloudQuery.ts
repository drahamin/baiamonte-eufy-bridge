import { summarizeGuestS380DescriptorFailure, type GuestS380DescriptorFailure } from "./guestS380ParentIdentity";

export interface HomeBaseCloudQuery {
  query: "hub_inventory" | "device_descriptor" | "guest_camera_inventory";
  profile: "primary" | "guest";
  stationSerial?: string;
  category?: "none" | "eufy_home";
  expectedName?: string;
}

export type HomeBaseCloudQueryResult =
  | { status: "unsupported" | "not_ready" | "busy" | "scope_missing" }
  | ({ status: "unavailable" } & GuestS380DescriptorFailure)
  | {
      status: "ok";
      cameraPresent: boolean;
      matchingRows: number;
      parent: "matched" | "unverified";
      channel: "matched" | "unverified";
    }
  | {
      status: "ok";
      stationPresent: boolean;
      matchingRows: number;
      nameMatch: "matched" | "mismatched" | "conflicting" | "absent" | "not_requested";
      cloudReportedHub?: {
        model?: string;
        firmware?: string;
        hardware?: string;
      };
    };

export function summarizeHomeBaseCloudInventory(
  rows: unknown[] | undefined, query: HomeBaseCloudQuery, stationSerial: string,
): HomeBaseCloudQueryResult {
  if (!rows || rows.length > 2048) {
    return { status: "unavailable", reason: "descriptor_array_missing" };
  }
  const hubs = query.query === "hub_inventory";
  const idField = hubs ? "station_sn" : "device_sn";
  const nameField = hubs ? "station_name" : "device_name";
  let matchingRows = 0;
  let matchingHub: Record<string, unknown> | undefined;
  const names = new Set<string>();
  for (const entry of rows) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (row[idField] !== stationSerial || (hubs && row.device_sn)) continue;
    matchingRows++;
    if (hubs) matchingHub = row;
    const name = row[nameField];
    if (typeof name === "string" && name.trim()) names.add(name.trim().toLowerCase());
  }
  const expectedName = query.expectedName?.trim().toLowerCase();
  const nameMatch = !expectedName ? "not_requested" : !names.size ? "absent"
    : names.size > 1 ? "conflicting" : names.has(expectedName) ? "matched" : "mismatched";
  const inventory = { status: "ok", stationPresent: matchingRows > 0, matchingRows, nameMatch } satisfies HomeBaseCloudQueryResult;
  if (!matchingHub || matchingRows !== 1) return inventory;

  const model = matchingHub.station_model;
  const firmware = cloudVersion(matchingHub.main_sw_version);
  const hardware = cloudVersion(matchingHub.main_hw_version);
  const cloudReportedHub = {
    ...(model === "T8030" || model === "T9000" ? { model } : {}),
    ...(firmware ? { firmware } : {}),
    ...(hardware ? { hardware } : {}),
  };
  return Object.keys(cloudReportedHub).length ? { ...inventory, cloudReportedHub } : inventory;
}

function cloudVersion(value: unknown): string | undefined {
  return typeof value === "string" && value === value.trim() && /^(?:[vV])?\d{1,5}(?:\.\d{1,5}){1,5}$/.test(value) ? value : undefined;
}

export function summarizeGuestCameraInventory(
  rows: unknown[] | undefined, cameraSerial: string, stationSerial: string, channel: number,
): HomeBaseCloudQueryResult {
  if (!rows || rows.length > 2048) {
    return { status: "unavailable", reason: "descriptor_array_missing" };
  }
  const matches = rows.filter((entry): entry is Record<string, unknown> =>
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry) &&
      (entry as Record<string, unknown>).device_sn === cameraSerial));
  const cameraPresent = matches.length > 0;
  return {
    status: "ok",
    cameraPresent,
    matchingRows: matches.length,
    parent: cameraPresent && matches.every(row => row.station_sn === stationSerial) ? "matched" : "unverified",
    channel: cameraPresent && matches.every(row =>
      row.station_sn === stationSerial && row.device_channel === channel) ? "matched" : "unverified",
  };
}

export function summarizeHomeBaseCloudFailure(error: unknown, validSession: boolean): HomeBaseCloudQueryResult {
  return { status: "unavailable", ...summarizeGuestS380DescriptorFailure(error, validSession) };
}
