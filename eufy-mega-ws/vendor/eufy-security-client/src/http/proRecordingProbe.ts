/** Configure one Pro diagnostic by exact retained locator or authenticated disk interval. */
export function parseProRecordingProbe(value: string) {
  const match = /^([A-Z0-9]{8,32})\/(pro-recording:[1-9][0-9]{0,15}:[1-9][0-9]{0,5}:[1-9][0-9]{0,3}|@\d{13}-\d{13})\/(\d{10})$/.exec(value);
  if (!match) return undefined;
  const [, camera, target, expiry] = match;
  return { camera, target, expiresAt: Number(expiry) * 1000 };
}

export function bindProRecordingInterval(config: ReturnType<typeof parseProRecordingProbe>,
  rows: ReadonlyArray<Record<string, unknown>>): string | undefined {
  if (!config?.target.startsWith("@")) return undefined;
  const [start, end] = config.target.slice(1).split("-").map(Number);
  if (end <= start || end - start > 120000) return undefined;
  const matches = rows.filter(row =>
    (row.device_sn ?? row.deviceSn ?? row.device_serial ?? row.deviceSerial) === config.camera &&
    row.start_utc === start && row.end_utc === end);
  if (matches.length !== 1) return undefined;
  const row = matches[0];
  const id = row.record_id ?? row.recordId;
  const frames = row.frame_num;
  if ((row.storage_type ?? row.storageType) !== 2 || row.write_status !== 1 ||
      typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < 2 || frames > 3600) return undefined;
  return `pro-recording:${id}:${end - start}:${frames}`;
}
