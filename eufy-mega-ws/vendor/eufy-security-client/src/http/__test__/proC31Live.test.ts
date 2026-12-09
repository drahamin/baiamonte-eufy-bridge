import { EventEmitter } from "events";
import { spawn } from "child_process";
import { Readable } from "stream";
import { Station } from "../station";

jest.mock("child_process", () => ({ spawn: jest.fn() }));

it("holds the Pro slot through close and publishes video only after a valid worker header", () => {
  const previousHelper = process.env.BAIAMONTE_PRO_EVENT_HELPER;
  process.env.BAIAMONTE_PRO_EVENT_HELPER = "/helper.py";
  const child = Object.assign(new EventEmitter(), {
    stdout: Object.assign(new EventEmitter(), { pause: jest.fn(), resume: jest.fn() }),
    stderr: { resume: jest.fn() },
    stdin: Object.assign(new EventEmitter(), { end: jest.fn() }),
    kill: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValue(child as never);
  const started = jest.fn();
  const station = {
    rawStation: { devices: [], member: { admin_user_id: "account" } },
    getSerial: () => "station",
    api: { getCountry: () => "IT" },
    mediaStations: new Map(),
    onStartLivestream: started,
    onStopLivestream: jest.fn(),
    proEventQueryRunning: false,
    proLive: undefined as { channel: number; stop: () => void } | undefined,
  };
  const start = (Station.prototype as unknown as { startProLivestream(channel: number): void }).startProLivestream;
  try {
    start.call(station, 7);
    expect(station.proEventQueryRunning).toBe(true);
    expect(() => start.call(station, 8)).toThrow("busy");
    const header = Buffer.from([80, 82, 76, 86, 1, 64, 0, 48, 0]);
    child.stdout.emit("data", header.subarray(0, 5));
    expect(started).not.toHaveBeenCalled();
    const video = Buffer.from([0, 0, 0, 1, 64, 1]);
    child.stdout.emit("data", Buffer.concat([header.subarray(5), video]));
    expect(started).toHaveBeenCalledWith(7, expect.objectContaining({ videoWidth: 64 }), expect.any(Readable), expect.any(Readable));
    expect(started.mock.calls[0][2].read()).toEqual(video);
    station.proLive?.stop();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(station.proEventQueryRunning).toBe(true);
    child.emit("close", 0);
    expect(station.proEventQueryRunning).toBe(false);
    expect(station.onStopLivestream).toHaveBeenCalledWith(7);
  } finally {
    if (previousHelper === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
    else process.env.BAIAMONTE_PRO_EVENT_HELPER = previousHelper;
  }
});
