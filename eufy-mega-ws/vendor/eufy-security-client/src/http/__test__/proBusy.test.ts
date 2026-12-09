import { Station } from "../station";
import { StationBusyError, NotSupportedError } from "../../error";

describe("Pro control admission", () => {
 it("returns a typed busy outcome without starting a second recording read", () => {
  const old=process.env.BAIAMONTE_PRO_EVENT_HELPER;process.env.BAIAMONTE_PRO_EVENT_HELPER="/synthetic/helper";
  const station={hasCommand:()=>true,isStationHomeBasePro:()=>true,proOperation:"event-index",databaseQueryAicEventsWebRtc:jest.fn()};
  try {
   expect(()=>Station.prototype.databaseQueryAicEvents.call(station as unknown as Station,new Date(0),new Date(),10)).toThrow(StationBusyError);
   expect(station.databaseQueryAicEventsWebRtc).not.toHaveBeenCalled();expect(station.proOperation).toBe("event-index");
  }finally{if(old===undefined)delete process.env.BAIAMONTE_PRO_EVENT_HELPER;else process.env.BAIAMONTE_PRO_EVENT_HELPER=old;}
 });
 it("distinguishes unavailable helper configuration from an occupied image slot", () => {
  const old=process.env.BAIAMONTE_PRO_EVENT_HELPER;
  const station={hasCommand:()=>true,isStationHomeBasePro:()=>true,getSerial:()=>"synthetic",proOperation:undefined as string | undefined,mediaStations:new Map(),runProRequest:jest.fn()};
  try {
   delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
   expect(()=>Station.prototype.downloadImage.call(station as unknown as Station,"/synthetic.jpg")).toThrow(NotSupportedError);
   process.env.BAIAMONTE_PRO_EVENT_HELPER="/synthetic/helper";station.proOperation="event-index";
   expect(()=>Station.prototype.downloadImage.call(station as unknown as Station,"/synthetic.jpg")).toThrow(StationBusyError);
   expect(station.runProRequest).not.toHaveBeenCalled();expect(station.proOperation).toBe("event-index");
  }finally{if(old===undefined)delete process.env.BAIAMONTE_PRO_EVENT_HELPER;else process.env.BAIAMONTE_PRO_EVENT_HELPER=old;}
 });
});
