import { jest } from "@jest/globals";
import { Client } from "../server.js";
import { ErrorCode } from "../error.js";
import { StationBusyError } from "eufy-security-client";

describe("explicit station busy responses", () => {
 function setup(error: Error) {
  const client=Object.create(Client.prototype) as any;
  Object.assign(client,{schemaVersion:21,logger:{debug:jest.fn(),error:jest.fn()},instanceHandlers:{station:jest.fn().mockRejectedValue(error)},sendResultError:jest.fn(),sendResultSuccess:jest.fn()});
  return client;
 }
 it("reports a retryable busy code instead of unknown_error",async()=>{
  const client=setup(new StationBusyError());
  await client.receiveMessage(Buffer.from(JSON.stringify({messageId:"test",command:"station.database_query_aic_events"})));
  expect(client.sendResultError).toHaveBeenCalledWith("test",ErrorCode.stationBusy);
  expect(client.logger.error).not.toHaveBeenCalled();
 });
 it("keeps genuinely unknown failures visible even when their message contains busy",async()=>{
  const client=setup(new Error("synthetic unexpected busy failure"));
  await client.receiveMessage(Buffer.from(JSON.stringify({messageId:"test",command:"station.database_query_aic_events"})));
  expect(client.sendResultError).toHaveBeenCalledWith("test",ErrorCode.unknownError);
  expect(client.logger.error).toHaveBeenCalledWith("Unexpected error",expect.any(Object));
 });
});
