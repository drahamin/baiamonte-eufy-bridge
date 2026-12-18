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
    stderr: new EventEmitter(),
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
    proOperation: undefined as string | undefined,
    proLive: undefined as { channel: number; stop: () => void } | undefined,
  };
  const start = (Station.prototype as unknown as { startProLivestream(channel: number, player?: { admin_user_id?: string }): void }).startProLivestream;
  try {
    start.call(station, 7);
    expect(station.proOperation).toBe("live");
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
    expect(station.proOperation).toBe("live");
    child.emit("close", 0);
    expect(station.proOperation).toBe(undefined);
    expect(station.onStopLivestream).toHaveBeenCalledWith(7);
  } finally {
    if (previousHelper === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
    else process.env.BAIAMONTE_PRO_EVENT_HELPER = previousHelper;
  }
});

it.each([false, true])("binds the authenticated C31 worker and scopes the longer deadline to steering=%s", async (steering) => {
  const previousHelper = process.env.BAIAMONTE_PRO_EVENT_HELPER;
  const previousNative = process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
  const previousPtz = process.env.BAIAMONTE_PRO_C31_NATIVE_PTZ;
  const timer = jest.spyOn(global, "setTimeout");
  process.env.BAIAMONTE_PRO_C31_NATIVE_PTZ = steering ? "1" : "0";
  process.env.BAIAMONTE_PRO_EVENT_HELPER = "/helper.py";
  process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = "1";
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { end: jest.fn(), write: jest.fn() }),
    kill: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValue(child as never);
  const nativeRtc = { p2p_did: "synthetic" };
  const getNativeRtcRecord = jest.fn(async () => nativeRtc);
  const station = {
    rawStation: { devices: [], member: { admin_user_id: "account" } },
    getSerial: () => "T9000TEST",
    api: { getCountry: () => "IT", getNativeRtcRecord },
    mediaStations: new Map(),
    onStopLivestream: jest.fn(),
  };
  const start = (Station.prototype as unknown as { startProLivestream(channel: number, player?: { admin_user_id?: string }): void }).startProLivestream;
  try {
    start.call(station, 12, { admin_user_id: "camera-account" });
    await Promise.resolve();
    expect(getNativeRtcRecord).toHaveBeenCalledWith("T9000TEST");
    expect(timer).toHaveBeenCalledWith(expect.any(Function), steering ? 154_000 : 122_000);
    const config = steering ? child.stdin.write : child.stdin.end;
    expect(JSON.parse(config.mock.calls[0][0])).toMatchObject({
      nativeLive: true, nativePtz: steering, nativeRtc, cameraModel: "T817L", cameraChannel: 12, stationSn: "T9000TEST",
      accountId: "account", cameraAdminUserId: "camera-account", cameraCommandAccount: "camera-account",
    });
  } finally {
    child.emit("close", 0);
    timer.mockRestore();
    if (previousPtz === undefined) delete process.env.BAIAMONTE_PRO_C31_NATIVE_PTZ;
    else process.env.BAIAMONTE_PRO_C31_NATIVE_PTZ = previousPtz;
    if (previousHelper === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
    else process.env.BAIAMONTE_PRO_EVENT_HELPER = previousHelper;
    if (previousNative === undefined) delete process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
    else process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = previousNative;
  }
});

it.each([
  ["stored-image", 5_000, false],
  ["stored-image", 5_000, true],
  ["event-index", 20_000, false],
  ["event-index", 32_000, true],
])("waits once for an active %s read up to %s milliseconds (queued=%s)", async (operation, waitMs, queued) => {
  jest.useFakeTimers();
  const station = {
    getSerial: () => "station", isStationHomeBasePro: () => true,
    proOperation: operation,
    proReadCompletion: new Promise<void>(() => undefined),
    proLiveWaitingForRead: false,
  };
  const device = { getStationSerial: () => "station", getModel: () => "T817L" };
  const defer = Station.prototype.deferC31LiveForCurrentRead.bind(station as never);
  try {
    const waiting = defer(device as never, queued);
    expect(station.proLiveWaitingForRead).toBe(true);
    expect(() => defer(device as never)).toThrow("busy");
    if (operation === "event-index") {
      const startIndex = Station.prototype.databaseQueryAicEvents.bind(station as never);
      const startImage = Station.prototype.downloadImage.bind(station as never);
      const original = process.env.BAIAMONTE_PRO_EVENT_HELPER;
      process.env.BAIAMONTE_PRO_EVENT_HELPER = "/unused-fixture-helper";
      Object.assign(station, { hasCommand: () => true, mediaStations: new Map() });
      station.proOperation = undefined as never;
      try {
        expect(() => startIndex(new Date(0), new Date(1))).toThrow("busy");
        expect(() => startImage("/fixture/image")).toThrow("busy");
        expect(() => defer(device as never)).toThrow("busy");
      } finally {
        station.proOperation = operation;
        if (original === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
        else process.env.BAIAMONTE_PRO_EVENT_HELPER = original;
      }
    }
    let completed = false;
    const expired = expect(waiting!.ready).rejects.toThrow("busy").then(() => { completed = true; });
    await jest.advanceTimersByTimeAsync(waitMs - 1);
    expect(completed).toBe(false);
    expect(station.proLiveWaitingForRead).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await expired;
    expect(station.proLiveWaitingForRead).toBe(false);
    station.proOperation = "recording";
    expect(defer(device as never)).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});


it("reserves the slot after the index finishes until its owner dispatches", async () => {
  let finishRead!: () => void;
  const station = {
    getSerial: () => "station", isStationHomeBasePro: () => true,
    proOperation: "event-index",
    proReadCompletion: new Promise<void>(resolve => { finishRead = resolve; }),
    proLiveWaitingForRead: false,
  };
  const device = { getStationSerial: () => "station", getModel: () => "T817L" };
  const deferred = Station.prototype.deferC31LiveForCurrentRead.call(station as never, device as never);
  expect(deferred).toBeDefined();
  expect(station.proLiveWaitingForRead).toBe(true);
  finishRead();
  await expect(deferred!.ready).resolves.toBe(true);
  station.proOperation = undefined as never;
  expect(station.proLiveWaitingForRead).toBe(true);
  expect(() => Station.prototype.deferC31LiveForCurrentRead.call(station as never, device as never)).toThrow("busy");
  deferred!.release();
  expect(station.proLiveWaitingForRead).toBe(false);
});

it("cancelled wait never claims the slot or releases a newer reservation", async () => {
  let finishRead!: () => void;
  const station = {
    getSerial: () => "station", isStationHomeBasePro: () => true,
    proOperation: "event-index",
    proReadCompletion: new Promise<void>(resolve => { finishRead = resolve; }),
    proLiveWaitingForRead: false,
  };
  const device = { getStationSerial: () => "station", getModel: () => "T817L" };
  const defer = Station.prototype.deferC31LiveForCurrentRead.bind(station as never);
  const first = defer(device as never)!;
  first.release();
  await expect(first.ready).resolves.toBe(false);
  const second = defer(device as never)!;
  first.release();
  expect(station.proLiveWaitingForRead).toBe(true);
  finishRead();
  await expect(second.ready).resolves.toBe(true);
  second.release();
  expect(station.proLiveWaitingForRead).toBe(false);
});

it.each(["T8417", "T8419", "T8214", "T8222-Z", "T8134", "T8173"])("routes a %s bound to HomeBase Pro through one web worker with C31 native enabled", (model) => {
  const previousHelper = process.env.BAIAMONTE_PRO_EVENT_HELPER;
  const previousNative = process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
  process.env.BAIAMONTE_PRO_EVENT_HELPER = "/helper.py";
  process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = "1";
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { end: jest.fn() }),
    kill: jest.fn(),
  });
  jest.mocked(spawn).mockClear().mockReturnValue(child as never);
  const station = {
    rawStation: { devices: [], member: { admin_user_id: "fixture" } },
    getSerial: () => "T9000FIXTURE",
    isStationHomeBasePro: () => true,
    api: { getCountry: () => "US", getNativeRtcRecord: jest.fn() },
    mediaStations: new Map(),
    onStopLivestream: jest.fn(),
    startProLivestream: Reflect.get(Station.prototype, "startProLivestream"),
  };
  const camera = {
    getStationSerial: () => "T9000FIXTURE",
    getModel: () => model,
    getChannel: () => 4,
    getRawDevice: () => ({ member: {} }),
    hasCommand: () => true,
  };
  try {
    Station.prototype.startLivestream.call(station as never, camera as never);
    expect(spawn).toHaveBeenCalledTimes(1);
    const input = JSON.parse(child.stdin.end.mock.calls[0][0]);
    expect(input).toMatchObject({ mode: "live", stationSn: "T9000FIXTURE", cameraModel: model, cameraChannel: 4 });
    expect(input).not.toHaveProperty("c31OfferRecovery");
    expect(station.api.getNativeRtcRecord).not.toHaveBeenCalled();
    child.emit("close", 1);
    expect(station.onStopLivestream).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    if (previousNative === undefined) delete process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
    else process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = previousNative;
    if (previousHelper === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
    else process.env.BAIAMONTE_PRO_EVENT_HELPER = previousHelper;
  }
});
