import { DeviceType } from "./types";

type ParentInventoryRow = {
  readonly name: string;
  readonly perHome: boolean;
};

/** Summarize only the names attached to the exact, in-scope parent serial. */
export function checkGuestS380ParentName(
  rows: readonly ParentInventoryRow[],
  expectedName: string,
): "matched" | "mismatched" | "conflicting" | "unverified" {
  const normalize = (name: string): string => name.trim().toLowerCase();
  const names = new Set(rows.map(row => normalize(row.name)).filter(Boolean));
  if (names.size > 1) return "conflicting";

  const expected = normalize(expectedName);
  const perHomeName = rows.find(row => row.perHome && normalize(row.name))?.name;
  if (!expected || !perHomeName) return "unverified";
  return normalize(perHomeName) === expected ? "matched" : "mismatched";
}

/** Compare named descriptor rows for the previously resolved S380 in the requested Home. */
export function checkGuestS380ParentDescriptor(
  rows: readonly unknown[],
  parentSerial: string,
  expectedHome: string,
  expectedName: string,
): ReturnType<typeof checkGuestS380ParentName> {
  if (rows.length > 2048) return "unverified";
  const names: ParentInventoryRow[] = [];
  const homes = new Set<string>(expectedHome ? [expectedHome] : []);
  for (const entry of rows) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (row.device_sn !== parentSerial) continue;
    if (row.house_id !== undefined && row.house_id !== "") {
      if (typeof row.house_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.house_id)) return "conflicting";
      homes.add(row.house_id);
      if (homes.size > 1) return "conflicting";
    }
    if (row.device_type !== undefined && row.device_type !== DeviceType.HB3) return "conflicting";
    if (typeof row.device_name === "string") {
      names.push({ name: row.device_name, perHome: true });
    }
  }
  return checkGuestS380ParentName(names, expectedName);
}
