/** Validate paths from an S380 history row, including the confirmed internal and HDD volumes. */
export function homeBase3RecordingPath(channel: number, value: string): string | undefined {
  if (!Number.isInteger(channel) || channel < 0 || channel > 99) return undefined;
  const camera = `Camera${String(channel).padStart(2, "0")}`;
  if (value.length === 14 && /^\d{14}$/.test(value)) {
    return `/zx/emmcdata/${camera}/${value.slice(0, 6)}/${value}/${value}.zxvideo`;
  }
  const match = /^\/zx\/(?:emmcdata|hdd_data[01])\/(Camera\d{2})\/(\d{6})\/(\d{14})\/\3\.zxvideo$/.exec(value);
  if (match?.[0] === value && match[1] === camera && match[3].startsWith(match[2])) return value;
  return undefined;
}

/** T8030 stored video is plaintext after its 22-byte header, including split keyframes. */
export function homeBase3RecordingPayload(frame: Buffer): Buffer | undefined {
  if (frame.length < 22) return undefined;
  const size = frame.readUInt32LE(0);
  if (!size || size > 400_000 || frame.length !== 22 + size) return undefined;
  return frame.subarray(22);
}

/** A full, provider-supplied S380 reference. Keep the volume exactly as reported. */
export function guestS380SavedPath(channel: number, path: string): string | undefined {
  if (!Number.isInteger(channel) || channel < 0 || channel > 99) return undefined;
  const match = /^\/zx\/(?:emmcdata|hdd_data[0-9]{1,3})\/Camera([0-9]{2})\/([0-9]{6})\/([0-9]{14})\/\3\.zxvideo$/.exec(path);
  if (match?.[0] === path && Number(match[1]) === channel && match[3].slice(0, 6) === match[2]) return path;
  return undefined;
}
