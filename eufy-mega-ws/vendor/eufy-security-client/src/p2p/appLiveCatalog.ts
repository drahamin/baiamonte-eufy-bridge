/** Selected standalone camera frames from the app bundle corpus; see appLiveCatalog.json. */
import catalog from "./appLiveCatalog.json";

export function hasAppOwnLiveCatalog(serial: string): boolean {
  return catalog.models.some(model => serial.startsWith(model));
}

export function appOwnLiveStart(serial: string, channel: number, account: string, key: string, now = Date.now()): string {
  if (!hasAppOwnLiveCatalog(serial) || !Number.isInteger(channel) || channel < 0 || channel > 254 || !account || !key)
    throw new Error("Invalid app camera live context");
  const values: Record<string, string | number> = {$channel: channel, $userId: account, $key: key, $entryType: 0, $now: String(now)};
  const fill = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith("$")) {
      if (!(value in values)) throw new Error("Unknown camera frame placeholder");
      return values[value];
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,fill(v)]));
    return value;
  };
  return JSON.stringify({commandType: catalog.standalone.start.subCmd, data: fill(catalog.standalone.start.payload)});
}
