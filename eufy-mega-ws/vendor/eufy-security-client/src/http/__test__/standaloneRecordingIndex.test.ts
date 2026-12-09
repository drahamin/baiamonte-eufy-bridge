import { Station } from "../station";

describe("standalone recording index cursor", () => {
  it.each([
    ["T8171", ["synthetic-camera"], "0"],
    ["T817L", ["synthetic-camera"], "0"],
    ["T8134", ["synthetic-camera"], "20261209000000"],
    ["T8030", ["synthetic-camera"], "20261209000000"],
    ["T9000", ["synthetic-camera"], "20261209000000"],
    ["T8171", ["another-camera"], "20261209000000"],
    ["T8171", [], "20261209000000"],
  ])("keeps the cursor scoped to the verified own-camera route %s %j", (model, serials, expected) => {
    const send = jest.fn();
    const station = {
      hasCommand: () => true,
      getSerial: () => "synthetic-camera",
      getModel: () => model,
      isStationHomeBasePro: () => model === "T9000",
      rawStation: { member: { admin_user_id: "synthetic-account" } },
      p2pSession: { sendCommandWithStringPayload: send },
    };
    Station.prototype.databaseQueryLocal.call(station as unknown as Station,
      serials as string[], new Date(2026, 11, 9), new Date(2026, 11, 9));
    expect(send).toHaveBeenCalledTimes(1);
    const wire = JSON.parse(send.mock.calls[0][0].value);
    expect(wire.payload.payload.start_time).toBe(expected);
    expect(wire.payload.payload.device_info).toEqual((serials as string[]).map(serial => ({ device_sn: serial })));
    expect(wire.mChannel).toBe(model === "T9000" ? 255 : 0);
    expect(wire.payload.payload.start_date).toBe("20261209");
    expect(wire.payload.payload.end_date).toBe("20261209");
  });
});
