import { Station } from "../station";
import { bindProRecordingInterval, parseProRecordingProbe } from "../proRecordingProbe";
import { StationBusyError } from "../../error";
import { rootHTTPLogger } from "../../logging";
function setup() {
  const camera = {getSerial: () => "T8600TESTCAMERA1",getStationSerial: () => "pro",getChannel: () => 7};
  const clip = {recordId:42,cameraChannel:7,codec:"h264",decodedFrames:397,fps:15,width:1920,height:1080,data:Buffer.from([0,0,0,1,0x65,1]).toString("base64")};
  const station = {getSerial:()=>"pro",isStationHomeBasePro:()=>true,isLiveStreaming:()=>false,mediaStations:new Map(),proOperation:undefined as string | undefined, proNativeRecordingProbeLocator:undefined as string | undefined,
    runProRequest:jest.fn(async()=>({data:{recording:clip}})),onStartDownload:jest.fn(),onFinishDownload:jest.fn()};
  const download = (path="pro-recording:42") => (Station.prototype as any).downloadProRecording.call(station,camera,path);
  return {station,camera,clip,download};
}
describe("Pro record-ID stored playback",()=>{
 const previous=process.env.BAIAMONTE_PRO_EVENT_HELPER;
 beforeEach(()=>{process.env.BAIAMONTE_PRO_EVENT_HELPER="/test/helper.py"});
 afterAll(()=>{if(previous===undefined)delete process.env.BAIAMONTE_PRO_EVENT_HELPER;else process.env.BAIAMONTE_PRO_EVENT_HELPER=previous});
 it("binds the requested record to its camera and uses stored recording mode",async()=>{
  const {station,download}=setup();await download();
  expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py",expect.any(Date),expect.any(Date),1,{mode:"recording",cameraChannel:7,recordId:42});
  expect(station.onStartDownload).toHaveBeenCalledTimes(1);
  expect(station.proOperation).toBe(undefined);
 });
 it.each(["/guessed/file.mp4","pro-recording:0","pro-recording:-1","pro-recording:9007199254740992","pro-recording:42/../43"])("rejects malformed or guessed locators %s",async path=>{
  const {station,download}=setup();await expect(download(path)).rejects.toThrow();expect(station.runProRequest).not.toHaveBeenCalled();
 });
 it("leaves an existing Pro operation intact",async()=>{
  const {station,download}=setup();station.proOperation="event-index";
  await expect(download()).rejects.toThrow(StationBusyError);expect(station.proOperation).toBe("event-index");expect(station.runProRequest).not.toHaveBeenCalled();
 });
 it("records the validation stage without exposing the response or publishing a clip", async () => {
   const warn = jest.spyOn(rootHTTPLogger, "warn").mockImplementation(() => undefined);
   try {
     const { station, clip, download } = setup();
     Object.assign(clip, { recordId: 99, privateMarker: "not for logs" });
     await expect(download()).rejects.toThrow("Invalid Pro recording response");
     expect(warn).toHaveBeenCalledWith("HomeBase Pro saved recording rejected", { stage: "response_validation" });
     expect(station.onStartDownload).not.toHaveBeenCalled();
     expect(station.proOperation).toBeUndefined();
   } finally {
     warn.mockRestore();
   }
 });
 it.each(["recordId","cameraChannel"])("does not publish data for a different %s",async key=>{
  const {station,clip,download}=setup();(clip as any)[key]=99;
  await expect(download()).rejects.toThrow("Invalid Pro recording response");expect(station.onStartDownload).not.toHaveBeenCalled();expect(station.proOperation).toBe(undefined);
 });
 it("releases its hardware admission after a transfer error",async()=>{
  const {station,download}=setup();station.runProRequest.mockRejectedValueOnce(new Error("no media"));await expect(download()).rejects.toThrow("no media");expect(station.proOperation).toBe(undefined);
 });


describe("one saved recording on the native transport", () => {
  const locator = "pro-recording:42:26391:397";
  const probeTarget = "T8600TESTCAMERA1";
  const env = "BAIAMONTE_PRO_NATIVE_RECORDING_PROBE";
  const previous = process.env[env];
  const configure = (offsetSeconds: number) => {
    process.env[env] = `${probeTarget}/${locator}/${Math.floor(Date.now() / 1000) + offsetSeconds}`;
  };
  afterEach(() => {
    if (previous === undefined) delete process.env[env];
    else process.env[env] = previous;
  });
  it("selects native only for the one matching camera and retained locator", async () => {
    configure(120);
    const { camera, station, download } = setup();
    camera.getSerial = () => "T8600OTHERDEVICE";
    await download(locator);
    camera.getSerial = () => probeTarget;
    await download();
    await download(locator);
    expect(station.runProRequest.mock.calls.map(call => call.at(-1))).toEqual([
      { mode: "recording", cameraChannel: 7, recordId: 42, durationMs: 26391, expectedFrames: 397 },
      { mode: "recording", cameraChannel: 7, recordId: 42 },
      { mode: "recording", cameraChannel: 7, recordId: 42, durationMs: 26391, expectedFrames: 397, nativeRecording: true },
    ]);
    await expect(download(locator)).rejects.toThrow("expired or already used");
    expect(station.runProRequest).toHaveBeenCalledTimes(3);
  });
  it("fails closed when the configured value cannot identify a bounded clip", async () => {
    process.env[env] = `${probeTarget}/pro-recording:42`;
    const { station, download } = setup();
    await expect(download(locator)).rejects.toThrow("Invalid scoped native recording probe");
    expect(station.runProRequest).not.toHaveBeenCalled();
  });
  it.each([-60, 1000])("rejects an exact target outside the short validity window (%s)", async offset => {
    configure(offset);
    const { station, download } = setup();
    await expect(download(locator)).rejects.toThrow("expired or already used");
    expect(station.runProRequest).not.toHaveBeenCalled();
  });
  it("requires a fresh unique disk row before attempting an interval-bound recording", async () => {
    const start = 1796915168028;
    const end = start + 26391;
    process.env[env] = `${probeTarget}/@${start}-${end}/${Math.floor(Date.now() / 1000) + 120}`;
    const { station, download } = setup();
    await expect(download(locator)).rejects.toThrow("no unique finalized disk recording");
    expect(station.runProRequest).not.toHaveBeenCalled();
    const probe = parseProRecordingProbe(process.env[env]);
    const saved = { device_sn: probeTarget, start_utc: start, end_utc: end,
      storage_type: 2, write_status: 1, record_id: 42, frame_num: 397 };
    expect(bindProRecordingInterval(probe, [{ ...saved, storage_type: 1 }])).toBeUndefined();
    expect(bindProRecordingInterval(probe, [{ ...saved, write_status: 0 }])).toBeUndefined();
    expect(bindProRecordingInterval(probe, [{ ...saved, end_utc: end + 1 }])).toBeUndefined();
    expect(bindProRecordingInterval(probe, [saved, { ...saved, record_id: 43 }])).toBeUndefined();
    station.proNativeRecordingProbeLocator = bindProRecordingInterval(
      probe, [{ ...saved, device_sn: "T8600OTHERDEVICE" }, saved]);
    expect(station.proNativeRecordingProbeLocator).toBe(locator);
    await download(locator);
    expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py", expect.any(Date), expect.any(Date), 1,
      { mode: "recording", cameraChannel: 7, recordId: 42, durationMs: 26391, expectedFrames: 397, nativeRecording: true });
  });
  it("keeps a busy admission available, then consumes the probe even if the transport fails", async () => {
    configure(120);
    const { station, download } = setup();
    station.proOperation = "event-index";
    await expect(download(locator)).rejects.toThrow(StationBusyError);
    station.proOperation = undefined;
    station.runProRequest.mockRejectedValueOnce(new Error("native transfer failed"));
    await expect(download(locator)).rejects.toThrow("native transfer failed");
    await expect(download(locator)).rejects.toThrow("expired or already used");
    expect(station.runProRequest).toHaveBeenCalledTimes(1);
  });
});

it("carries retained recording bounds and rejects unbounded metadata", async () => {
  process.env.BAIAMONTE_PRO_EVENT_HELPER = "/test/helper.py";
  const {station,download} = setup();
  await download("pro-recording:42:26391:397");
  expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py",expect.any(Date),expect.any(Date),1,
    {mode:"recording",cameraChannel:7,recordId:42,durationMs:26391,expectedFrames:397});
  for (const path of ["pro-recording:42:120001:397","pro-recording:42:5000:1","pro-recording:42:5000:3601"])
    await expect(download(path)).rejects.toThrow();
});

it("does not publish a clip which failed full decode validation", async () => {
  process.env.BAIAMONTE_PRO_EVENT_HELPER = "/test/helper.py";
  const {clip,station,download}=setup();
  clip.decodedFrames=0;
  await expect(download()).rejects.toThrow("Invalid Pro recording response");
  expect(station.onStartDownload).not.toHaveBeenCalled();
});

});
