import { Station } from "../station";
import { StationBusyError } from "../../error";
import { rootHTTPLogger } from "../../logging";
function setup() {
  const camera = {getStationSerial: () => "pro",getChannel: () => 7};
  const clip = {recordId:42,cameraChannel:7,codec:"h264",decodedFrames:397,fps:15,width:1920,height:1080,data:Buffer.from([0,0,0,1,0x65,1]).toString("base64")};
  const station = {getSerial:()=>"pro",isStationHomeBasePro:()=>true,isLiveStreaming:()=>false,mediaStations:new Map(),proOperation:undefined as string | undefined,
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
