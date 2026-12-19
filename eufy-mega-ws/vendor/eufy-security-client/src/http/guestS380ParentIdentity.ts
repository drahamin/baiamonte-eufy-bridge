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

export type GuestS380DescriptorFailure = {
  reason: "session_invalid" | "vendor_response" | "http_response" | "invalid_response" |
    "descriptor_array_missing" | "transport_timeout" | "transport_error" | "unknown";
  vendorCode?: number;
  httpStatus?: number;
  requestStage?: "key_exchange" | "endpoint";
};

const descriptorNetworkErrors = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE",
]);

/** Only fixed reasons and numeric response metadata may leave this diagnostic. */
export function summarizeGuestS380DescriptorFailure(
  error: unknown, validSession: boolean,
): GuestS380DescriptorFailure {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const vendorCode = typeof value.vendorCode === "number" && Number.isInteger(value.vendorCode) &&
    value.vendorCode !== 0 && Math.abs(value.vendorCode) <= 999999 ? value.vendorCode : undefined;
  const status = value.httpStatus;
  const httpStatus = typeof status === "number" && Number.isInteger(status) &&
    status >= 100 && status <= 599 ? status : undefined;
  const requestStage = value.requestStage;
  const metadata: Omit<GuestS380DescriptorFailure, "reason"> = {
    ...(requestStage === "key_exchange" || requestStage === "endpoint" ? { requestStage } : {}),
    ...(vendorCode !== undefined ? { vendorCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
  if (!validSession) return { reason: "session_invalid", ...metadata };
  if (vendorCode !== undefined) return { reason: "vendor_response", ...metadata };
  if (httpStatus !== undefined) return { reason: "http_response", ...metadata };
  if (value.name === "SyntaxError") return { reason: "invalid_response" };
  if (value.name === "TimeoutError" || value.code === "ETIMEDOUT") return { reason: "transport_timeout" };
  if (typeof value.code === "string" && descriptorNetworkErrors.has(value.code)) return { reason: "transport_error" };
  return { reason: "unknown" };
}
