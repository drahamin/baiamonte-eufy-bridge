import { summarizeGuestS380DescriptorFailure, type GuestS380DescriptorFailure } from "./guestS380ParentIdentity";

export interface HomeBaseCloudQuery {
  query: "hub_inventory" | "device_descriptor";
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
      stationPresent: boolean;
      matchingRows: number;
      nameMatch: "matched" | "mismatched" | "conflicting" | "absent" | "not_requested";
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
  const names = new Set<string>();
  for (const entry of rows) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (row[idField] !== stationSerial || (hubs && row.device_sn)) continue;
    matchingRows++;
    const name = row[nameField];
    if (typeof name === "string" && name.trim()) names.add(name.trim().toLowerCase());
  }
  const expectedName = query.expectedName?.trim().toLowerCase();
  const nameMatch = !expectedName ? "not_requested" : !names.size ? "absent"
    : names.size > 1 ? "conflicting" : names.has(expectedName) ? "matched" : "mismatched";
  return { status: "ok", stationPresent: matchingRows > 0, matchingRows, nameMatch };
}

export function summarizeHomeBaseCloudFailure(error: unknown, validSession: boolean): HomeBaseCloudQueryResult {
  return { status: "unavailable", ...summarizeGuestS380DescriptorFailure(error, validSession) };
}
