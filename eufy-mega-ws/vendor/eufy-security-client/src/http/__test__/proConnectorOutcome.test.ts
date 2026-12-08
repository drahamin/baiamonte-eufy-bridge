import { Station } from "../station";
import { DatabaseReturnCode } from "../../p2p/types";

describe("Pro verified connector outcomes", () => {
  const read = async (envelope: Record<string, unknown>) => {
    const publish = jest.fn();
    const station = { runProRequest: jest.fn().mockResolvedValue({ data: {}, ...envelope }), onDatabaseQueryAicEvents: publish };
    await (Station.prototype as any).databaseQueryAicEventsWebRtc.call(station, "/synthetic/helper", new Date(0), new Date(), 20);
    expect(publish).toHaveBeenCalledWith(DatabaseReturnCode.SUCCESSFUL, expect.any(Object));
    return publish.mock.calls[0][1];
  };
  it("reports native success without leaking helper inputs", async () => {
    const data = await read({ transport: "native", transportMode: "auto", webFallbackUsed: true, databaseReadMode: "combined_ai", rosterReturned: true, combinedAiStatus: "success", eventPersonStatus: "not_queried", endpoint: "private", accountId: "private" });
    expect(data.connector).toEqual({ transport: "native", mode: "auto", fallback_used: false, read_ms: expect.any(Number), history_read: "combined_ai", roster_status: "empty", combined_ai: "success", event_people: "not_queried" });
    expect(JSON.stringify(data)).not.toContain("private");
  });
  it("labels Web fallback and missing roster without inventing status", async () => {
    const data = await read({ transport: "web", transportMode: "auto", webFallbackUsed: true, databaseReadMode: "private", combinedAiStatus: "private" });
    expect(data.connector).toEqual(expect.objectContaining({ transport: "web", fallback_used: true, history_read: "unknown", roster_status: "not_returned", combined_ai: "unknown" }));
    expect((await read({})).connector).toBeUndefined();
  });
});
