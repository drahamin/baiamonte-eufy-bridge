import {Station} from "../station";
import {DatabaseReturnCode} from "../../p2p/types";
it("ends a failed Pro read with an unavailable event and releases its owned session",async()=>{
 const old=process.env.BAIAMONTE_PRO_EVENT_HELPER;process.env.BAIAMONTE_PRO_EVENT_HELPER="/synthetic/helper.py";
 const unavailable=jest.fn(),failure=jest.fn();
 const station={hasCommand:()=>true,isStationHomeBasePro:()=>true,proOperation:undefined as string | undefined,getSerial:()=>"T9000SYNTHETIC",onDatabaseQueryAicEvents:unavailable,databaseQueryAicEventsWebRtc:jest.fn().mockRejectedValue(new Error("synthetic transport failure"))};
 try{
  Station.prototype.databaseQueryAicEvents.call(station as unknown as Station,new Date(0),new Date(),100,failure);
  expect(station.proOperation).toBe("event-index");
  await new Promise(resolve=>setImmediate(resolve));
  expect(unavailable).toHaveBeenCalledWith(DatabaseReturnCode.ERROR_DB_NOT_READY,expect.objectContaining({record_list:[],personBasicInfoList:[]}));
  expect(failure).toHaveBeenCalledTimes(1);expect(station.proOperation).toBe(undefined);
 }finally{if(old===undefined)delete process.env.BAIAMONTE_PRO_EVENT_HELPER;else process.env.BAIAMONTE_PRO_EVENT_HELPER=old;}
});
