import { VideoCodec } from "./types";
/** Inspect only bounded, complete Annex-B units already decrypted by the owned session. */
export function videoBootstrap(data: Buffer, codec: VideoCodec): { keyframe: boolean; config: Buffer } {
  if (codec !== VideoCodec.H264 && codec !== VideoCodec.H265) return { keyframe: false, config: Buffer.alloc(0) };
  const offsets: { start: number; body: number }[] = [];
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] || data[i + 1]) continue;
    const n = data[i + 2] === 1 ? 3 : data[i + 2] === 0 && data[i + 3] === 1 ? 4 : 0;
    if (n) {
      if (offsets.length >= 4096) break;
      offsets.push({ start: i, body: i + n });
      i += n - 1;
    }
  }
  let keyframe = false,
    size = 0;
  const config: Buffer[] = [];
  for (let i = 0; i < offsets.length; i++) {
    const { start, body } = offsets[i],
      end = offsets[i + 1]?.start ?? data.length;
    if (body >= end || data[body] & 0x80) continue;
    const type = codec === VideoCodec.H265 ? (data[body] >> 1) & 63 : data[body] & 31;
    if (codec === VideoCodec.H265 && (body + 1 >= end || !(data[body + 1] & 7))) continue;
    keyframe ||= codec === VideoCodec.H265 ? type >= 16 && type <= 21 : type === 5;
    if (
      (codec === VideoCodec.H265 ? [32, 33, 34].includes(type) : [7, 8].includes(type)) &&
      size + end - start <= 65536
    ) {
      config.push(data.subarray(start, end));
      size += end - start;
    }
  }
  return { keyframe, config: Buffer.concat(config, size) };
}
