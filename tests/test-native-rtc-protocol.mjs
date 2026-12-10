import {zstdCompressSync} from "node:zlib";
import test from "node:test";
import assert from "node:assert/strict";
import {nativeInputs,readOnlyQuery,nativeCommandBody,nativeReply} from "../eufy-mega-ws/pro-events/native_rtc_protocol.mjs";
const c={stationSn:"T9000SYNTHETIC",nativeRtc:{p2p_did:"SYNTH-000001-TEST",p2p_license:"SYNTH",signaling_servers:["https://signal.example.invalid/path","https://192.0.2.7"]}};
test("native inputs use exact authorized record and existing authenticated app id",()=>{const a=nativeInputs(c,"account-one","existing-app-one"),b=nativeInputs(c,"account-two","existing-app-two");assert.equal(a.host,"192.0.2.7");assert.equal(a.domain,"signal.example.invalid");assert.equal(a.appId,nativeInputs(c,"account-one","existing-app-one").appId);assert.notEqual(a.appId,b.appId);});
test("missing route never invents a server or licence",()=>{for(const value of [{...c,nativeRtc:{}},{...c,stationSn:"T8030TEST"},{...c,nativeRtc:{...c.nativeRtc,signaling_servers:["https://signal.example.invalid"]}}])assert.throws(()=>nativeInputs(value,"account","existing-app"));});
test("only read-only event roster and stored-image queries cross native control",()=>{for(const table of ["person_basic_info","history_record_info","event_person_list"])assert.equal(readOnlyQuery(1350,Buffer.from(JSON.stringify({cmd:1306,payload:{cmd:10000,table}}))),true);assert.equal(readOnlyQuery(1350,Buffer.from(JSON.stringify({cmd:1308,payload:[{file:"/mnt/thumb.jpg"}]}))),true);for(const p of [{cmd:1003,payload:{}},{cmd:1306,payload:{cmd:10001,table:"person_basic_info"}},{cmd:1306,payload:{cmd:10000,table:"credentials"}},{cmd:1308,payload:[{file:"../../private"}]}])assert.equal(readOnlyQuery(1350,Buffer.from(JSON.stringify(p))),false);assert.equal(readOnlyQuery(1308,Buffer.from("{}")),false);});

test("native table frames include the app's station-channel envelope",()=>{const p={account_id:"synthetic",cmd:1306,payload:{cmd:10000,table:"person_basic_info",transaction:"unique"}};const n=JSON.parse(nativeCommandBody(1350,Buffer.from(JSON.stringify(p)),255));assert.equal(n.mChannel,255);assert.equal(n.mValue3,0);assert.deepEqual(n.payload,p.payload);assert.throws(()=>nativeCommandBody(1350,Buffer.from('{"cmd":1003}'),255));});

test("native replies unwrap bounded compressed JSON or complete portal frames",()=>{
 const h=Buffer.alloc(16);h.write("XZYH");h.writeUInt16LE(1306,4);const b=Buffer.from('{"cmd":10000,"data":[]}');h.writeUInt32LE(b.length,6);
 assert.deepEqual(nativeReply(h,zstdCompressSync(b)),Buffer.concat([h,b]));
 assert.deepEqual(nativeReply(h,zstdCompressSync(Buffer.concat([h,b]))),Buffer.concat([h,b]));
 assert.equal(nativeReply(h,Buffer.from([0x28,0xb5,0x2f,0xfd,1])),undefined);
 const wrong=Buffer.from(h);wrong.writeUInt16LE(1308,4);assert.equal(nativeReply(h,Buffer.concat([wrong,b])),undefined);
});

test("native calls never invent a trusted app identity",()=>{assert.throws(()=>nativeInputs(c,"account"));assert.throws(()=>nativeInputs(c,"account",""));assert.equal(nativeInputs(c,"account","existing-cloud-app").appId,"existing-cloud-app");});

import { Writable } from "node:stream";
import { writeWorkerMessage } from "../eufy-mega-ws/pro-events/native_rtc_protocol.mjs";
test("large native table output survives normal pipe backpressure", async () => {
  const chunks=[];
  const stream=new Writable({highWaterMark:1,write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));setTimeout(done,5);}});
  const data="x".repeat(128*1024);
  assert.equal(writeWorkerMessage(stream,{event:"frame",data}),true);
  await new Promise(resolve=>stream.end(resolve));
  assert.equal(JSON.parse(Buffer.concat(chunks).toString()).data,data);
});
test("native IPC output still rejects a full or closed pipe",()=>{
  let writes=0;
  assert.equal(writeWorkerMessage({writableLength:100,write(){writes++;}},{data:"x"},100),false);
  assert.equal(writeWorkerMessage({destroyed:true,write(){writes++;}},{data:"x"}),false);
  assert.equal(writes,0);
});

import { c31MediaCommands } from "../eufy-mega-ws/pro-events/native_rtc_protocol.mjs";

test("native C31 PM uses the exact app profile on the requested camera channel", () => {
  const cfg = {
    ...c, cameraModel: "T817L", cameraChannel: 8, accountId: "hub-account",
    cameraAdminUserId: "camera-account", cameraCommandAccount: "camera-account",
  };
  const commands = c31MediaCommands(cfg, () => 12345);
  const start = commands.start();
  assert.equal(start.cmd, 1350);
  assert.equal(start.channel, 8);
  assert.equal(start.flag, 0);
  const body = JSON.parse(start.body);
  assert.equal(body.cmd, 1003);
  assert.equal(body.account_id, "camera-account");
  assert.equal(body.payload.accountId, "camera-account");
  assert.equal(body.payload.ClientOS, "ANDROID");
  assert.deepEqual(body.payload.chn_list, [{ cameraType: 0, chn: 8, index: 0, sensor: 0 }]);
  assert.equal(body.payload.audio_chn, 8);
  assert.deepEqual(JSON.parse(commands.stop().body), {
    account_id: "camera-account", cmd: 1004, mChannel: 8, mValue3: 0,
    payload: { channel: 8, transaction: "12345" },
  });
  const absent = c31MediaCommands({ ...cfg, cameraAdminUserId: "", cameraCommandAccount: "signed-in-account" });
  assert.equal(JSON.parse(absent.start().body).payload.accountId, "");
  assert.equal(JSON.parse(absent.stop().body).account_id, "signed-in-account");
  for (const mismatch of [{ cameraModel: "T8170" }, { stationSn: "T8030OTHER" }, { cameraChannel: 255 }]) {
    assert.throws(() => c31MediaCommands({ ...cfg, ...mismatch }));
  }
});

import { c31MotionCommand } from "../eufy-mega-ws/pro-events/native_rtc_protocol.mjs";

test("native C31 PTZ issues a single camera-addressed step and rejects sweep", () => {
  for (const direction of [1, 2, 3, 4]) {
    const frame = c31MotionCommand(8, direction);
    assert.equal(frame.cmd, 1700);
    assert.equal(frame.channel, 8);
    assert.deepEqual(JSON.parse(frame.body), {
      commandType: 6030, data: { cmd_type: 1, rotate_type: direction, zoom: 1 },
    });
  }
  for (const d of [0, 5, "1", null]) assert.throws(() => c31MotionCommand(8, d));
  assert.throws(() => c31MotionCommand(255, 1));
});

import { nativeRecordingCommand, nativePlaybackFrames } from "../eufy-mega-ws/pro-events/native_rtc_protocol.mjs";

function xzyh(cmd, body, { channel = 10, flag = 10 } = {}) {
  const header = Buffer.alloc(16);
  header.write("XZYH");
  header.writeUInt16LE(cmd, 4);
  header.writeUInt32LE(body.length, 6);
  header[10] = 1;
  header[12] = channel;
  header[14] = flag;
  return Buffer.concat([header, body]);
}

test("native playback admits only the selected saved recording and never a live command", () => {
  const config = { mode: "recording", nativeRecording: true, recordId: 42, cameraChannel: 8 };
  const payload = { commandType: 6001, data: { cmd: 0, play_speed: 1, play_type: 1, record_id: 42 } };
  const wire = xzyh(1700, Buffer.from(JSON.stringify(payload)));
  assert.deepEqual(nativeRecordingCommand(wire, config, false), { body: wire.subarray(16), channel: 10, flag: 10 });
  assert.throws(() => nativeRecordingCommand(wire, { ...config, recordId: 43 }, false));
  assert.throws(() => nativeRecordingCommand(wire, { ...config, mode: "live" }, false));
  assert.throws(() => nativeRecordingCommand(wire, config, true));
  const live = xzyh(1700, Buffer.from(JSON.stringify({ ...payload, commandType: 1000 })));
  assert.throws(() => nativeRecordingCommand(live, config, false));
  const stop = xzyh(1700, Buffer.from(JSON.stringify({ ...payload, data: { ...payload.data, cmd: 3 } })), {channel: 8, flag: 0});
  assert.deepEqual(nativeRecordingCommand(stop, config, true), { body: stop.subarray(16), channel: 8, flag: 0 });
});

test("native playback assembles fragmented media and completion frames, not other commands", () => {
  const seen = [];
  const receive = nativePlaybackFrames((frame) => seen.push(Buffer.from(frame)));
  const video = xzyh(1300, Buffer.alloc(64));
  const end = xzyh(1303, Buffer.alloc(0));
  receive(video.subarray(0, 15));
  assert.equal(seen.length, 0);
  receive(Buffer.concat([video.subarray(15), xzyh(1350, Buffer.alloc(2)), end]));
  assert.deepEqual(seen, [video, end]);
  assert.throws(() => receive(Buffer.alloc(16)));
});


test("native alternate-link diagnostics classify bounded headers without accepting them as video", async () => {
  const { nativePlaybackOtherLink } = await import("../eufy-mega-ws/pro-events/native_rtc_protocol.mjs");
  const packet = Buffer.alloc(4096);
  packet.write("XZYH");
  packet.writeUInt16LE(1302, 4);
  packet.writeUInt32LE(packet.length - 16, 6);
  assert.deepEqual(nativePlaybackOtherLink(2, packet), {
    kind: "recording_other_type2", header: true, large: true,
  });
  assert.deepEqual(nativePlaybackOtherLink(0x62, packet.subarray(0, 12)), {
    kind: "recording_other_type62_63", header: false, large: false,
  });
  packet.writeUInt16LE(1304, 4);
  assert.deepEqual(nativePlaybackOtherLink(7, packet), {
    kind: "recording_other_type7", header: false, large: true,
  });
  assert.equal(nativePlaybackOtherLink(9, Buffer.alloc(0)).kind, "recording_other_unknown");
});

test("native stills use the exact T8160 and T8410 PM profiles only when opted in", () => {
  const settings = {
    stationSn: "T9000Fixture", cameraChannel: 8,
    cameraAdminUserId: "member", cameraCommandAccount: "member",
  };
  const indoor = JSON.parse(c31MediaCommands({
    ...settings, cameraModel: "T8410", nativeStill: true,
  }).start().body);
  const solo = JSON.parse(c31MediaCommands({
    ...settings, cameraModel: "T8160", nativeStill: true,
  }).start().body);
  const c31 = c31MediaCommands({ ...settings, cameraModel: "T817L", nativeStill: true }, () => 1000);
  const c31Live = c31MediaCommands({ ...settings, cameraModel: "T817L" }, () => 1000);
  assert.deepEqual(c31.start(), c31Live.start());
  assert.deepEqual(c31.stop(), c31Live.stop());
  assert.equal(indoor.payload.cameraType, 0);
  assert.equal(indoor.mValueStrSub, undefined);
  assert.equal(solo.payload.station_video_type, 0);
  assert.equal(solo.payload.cameraType, undefined);
  assert.equal(solo.mValueStrSub, "member");
  assert.equal(solo.mChannel, 8);
  assert.throws(() => c31MediaCommands({ ...settings, cameraModel: "T8160" }));
  assert.throws(() => c31MediaCommands({ ...settings, cameraModel: "T8134", nativeStill: true }));
});
