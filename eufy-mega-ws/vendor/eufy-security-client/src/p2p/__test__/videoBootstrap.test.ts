import { P2PClientProtocol } from "../session";
import { VideoUnitAssembler } from "../video";
import { CommandType, P2PDataType } from "../types";
import { videoBootstrap } from "../videoBootstrap";
import { VideoCodec } from "../types";
const nal = (h: number) => Buffer.from([0, 0, 0, 1, h, 1, 2, 3]);
it("preserves AVC SPS/PPS before an independently flagged IDR", () => {
  expect(videoBootstrap(nal(0x67), VideoCodec.H264)).toEqual({ keyframe: false, config: nal(0x67) });
  expect(videoBootstrap(nal(0x68), VideoCodec.H264)).toEqual({ keyframe: false, config: nal(0x68) });
  expect(videoBootstrap(nal(0x65), VideoCodec.H264).keyframe).toBe(true);
  expect(videoBootstrap(nal(0x41), VideoCodec.H264)).toEqual({ keyframe: false, config: Buffer.alloc(0) });
});
it("retains HEVC VPS/SPS/PPS and recognizes its actual IDR independently", () => {
  for (const h of [64, 66, 68]) expect(videoBootstrap(nal(h), VideoCodec.H265).config).toEqual(nal(h));
  expect(videoBootstrap(nal(38), VideoCodec.H265).keyframe).toBe(true);
  expect(videoBootstrap(nal(2), VideoCodec.H265).keyframe).toBe(false);
});
it("filters out unrelated NALs and bounds configuration retention", () => {
  const stream = Buffer.concat([nal(0x67), nal(0x41), nal(0x68), nal(0x65)]);
  expect(videoBootstrap(stream, VideoCodec.H264)).toEqual({
    keyframe: true,
    config: Buffer.concat([nal(0x67), nal(0x68)]),
  });
  expect(videoBootstrap(Buffer.concat([nal(0x67), Buffer.alloc(65536)]), VideoCodec.H264).config.length).toBe(0);
  expect(videoBootstrap(nal(0x65), VideoCodec.UNKNOWN).keyframe).toBe(false);
});

it("forwards separate T8423 decoder config before an unflagged keyframe through the real stream handler", () => {
  const p = Object.create(P2PClientProtocol.prototype) as any;
  const push = jest.fn();
  Object.assign(p, {
    rawStation: { station_sn: "T8423SYNTHETIC" },
    videoUnits: new VideoUnitAssembler(),
    waitForStreamData: jest.fn(),
    currentMessageState: {
      [P2PDataType.VIDEO]: {
        invalidStream: false,
        p2pStreamMetadata: { videoCodec: VideoCodec.H264 },
        p2pStreamFirstVideoDataReceived: true,
        p2pStreamFirstAudioDataReceived: true,
        p2pStreamNotStarted: false,
        receivedFirstIFrame: false,
        videoStream: { push },
      },
    },
  });
  let seq = 0;
  function send(body: Buffer) {
    const h = Buffer.alloc(22);
    h.writeUInt32LE(body.length);
    h[5] = 1;
    h.writeUInt16LE(seq++, 6);
    h.writeUInt16LE(64, 10);
    h.writeUInt16LE(48, 12);
    p.handleDataBinaryAndVideo({
      commandId: CommandType.CMD_VIDEO_FRAME,
      dataType: P2PDataType.VIDEO,
      channel: 0,
      signCode: 0,
      data: Buffer.concat([h, body]),
    });
  }
  send(nal(0x67));
  send(nal(0x68));
  send(nal(0x41));
  send(nal(0x65));
  expect(push.mock.calls.map((c) => c[0])).toEqual([nal(0x67), nal(0x68), nal(0x65)]);
});
