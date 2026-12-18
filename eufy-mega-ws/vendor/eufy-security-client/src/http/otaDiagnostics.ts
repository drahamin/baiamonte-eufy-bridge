const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const safeString = (value: unknown): string => (typeof value === "string" ? value : "");

const safeFieldNames = (record: Record<string, unknown>): string[] =>
  Object.keys(record)
    .filter((name) => /^[A-Za-z0-9_.-]{1,64}$/.test(name))
    .sort();

const safeText = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return null;
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : null;
};

const safeHostname = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length <= 255 ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

export const summarizeE10OtaRecords = (
  targetedRecords: Record<string, unknown>[],
  batchRecords: Record<string, unknown>[] = []
): Record<string, unknown> => {
  const record =
    targetedRecords[0] ?? batchRecords.find((item) => safeString(item.device_type).toUpperCase().startsWith("T87A0"));
  if (!record) return { recordFound: false, returnedFieldNames: [], packageObjects: [] };

  const packageObjects = Object.entries(record)
    .filter(([name, value]) => /package/i.test(name) && value && typeof value === "object" && !Array.isArray(value))
    .map(([name, value]) => {
      const packageRecord = recordOf(value);
      const filePath = packageRecord.file_path;
      const fileSize =
        typeof packageRecord.file_size === "number" &&
        Number.isFinite(packageRecord.file_size) &&
        packageRecord.file_size >= 0
          ? packageRecord.file_size
          : null;
      const fileMd5 =
        typeof packageRecord.file_md5 === "string" && /^[a-f0-9]{32}$/i.test(packageRecord.file_md5)
          ? packageRecord.file_md5.toLowerCase()
          : null;
      return {
        name,
        returnedFieldNames: safeFieldNames(packageRecord),
        filename: safeText(packageRecord.file_name, 255),
        size: fileSize,
        md5: fileMd5,
        filePathPresent: typeof filePath === "string" && filePath.length > 0,
        urlHostname: safeHostname(filePath),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  return {
    recordFound: true,
    returnedFieldNames: safeFieldNames(record),
    packageObjects,
    rom_version_name: safeText(record.rom_version_name, 128),
  };
};

/** OTA records may be wrapped in the Mega data/result/payload envelopes. */
export function readOtaRecordList(value: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (depth >= 4 || !value || typeof value !== "object") return undefined;
  const row = recordOf(value);
  if (Array.isArray(row.rom_versions)) return row.rom_versions;
  if (Array.isArray(row.devices)) return row.devices;
  if ("rom_version" in row || "rom_version_name" in row) return [row];
  for (const key of ["data", "result", "payload"]) {
    const child = readOtaRecordList(row[key], depth + 1);
    if (child !== undefined) return child;
  }
  return undefined;
}

/** Keep a bounded view of names and value types, never values or dynamic identifier-shaped keys. */
export function describeOtaReply(value: unknown, maxDepth = 6): Record<string, string[]> {
  const fields = new Map<string, Set<string>>();
  const visit = (node: unknown, path: string, depth: number): void => {
    if (depth > maxDepth || fields.size >= 48) return;
    const type = node === null ? "null" : Array.isArray(node) ? "array" : typeof node;
    const types = fields.get(path) ?? new Set<string>();
    types.add(type);
    fields.set(path, types);
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 3)) visit(item, path + "[]", depth + 1);
    } else if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node).slice(0, 48)) {
        if (/^[a-z][a-zA-Z0-9_]{0,47}$/.test(key) && !/^[a-f0-9]{12,}$/i.test(key) &&
            (key.length < 24 || key.includes("_"))) {
          visit(child, path + "." + key, depth + 1);
        }
      }
    }
  };
  visit(value, "$", 0);
  return Object.fromEntries([...fields].map(([path, types]) => [path, [...types].sort()]));
}
