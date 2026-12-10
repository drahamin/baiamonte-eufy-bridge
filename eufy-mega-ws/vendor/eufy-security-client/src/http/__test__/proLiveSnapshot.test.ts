import { Camera, Device } from "../device";
import { Station } from "../station";
const validPicture = () => ({
  data: {
    snapshot: {
      data: Buffer.from([255, 216, 255, 1, 2, 3]).toString("base64"),
      mimeType: "image/jpeg",
      capturedAt: new Date().toISOString(),
    },
  },
});
function setup() {
  const camera = Object.create(Camera.prototype) as Camera;
  jest.spyOn(camera, "getStationSerial").mockReturnValue("pro");
  jest.spyOn(camera, "getChannel").mockReturnValue(7);
  jest.spyOn(camera, "getModel").mockReturnValue("T8170");
  const station = {
    getSerial: () => "pro",
    isStationHomeBasePro: () => true,
    isLiveStreaming: jest.fn(() => false),
    mediaStations: new Map(),
    proOperation: undefined as string | undefined,
    runProRequest: jest.fn(async () => validPicture()),
  };
  const capture = (device: Device = camera) =>
    Station.prototype.captureLiveSnapshot.call(station as unknown as Station, device);
  return { camera, station, capture };
}
describe("explicit Pro RTC still", () => {
  const previous = process.env.BAIAMONTE_PRO_EVENT_HELPER;
  beforeEach(() => {
    process.env.BAIAMONTE_PRO_EVENT_HELPER = "/test/helper.py";
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.BAIAMONTE_PRO_EVENT_HELPER;
    else process.env.BAIAMONTE_PRO_EVENT_HELPER = previous;
  });
  it("uses snapshot mode on the camera's station channel and returns the real capture time", async () => {
    const { station, capture } = setup();
    const result = await capture();
    expect(Buffer.from(result.data, "base64").subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
    expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py", expect.any(Date), expect.any(Date), 1, {
      mode: "snapshot",
      cameraChannel: 7,
    });
    expect(station.proOperation).toBe(undefined);
  });
  it("enables RTC offer recovery only on the exact C31 model", async () => {
    const { camera, station, capture } = setup();
    jest.mocked(camera.getModel).mockReturnValue("T817L");
    await capture();
    expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py", expect.any(Date), expect.any(Date), 1, {
      mode: "snapshot",
      cameraChannel: 7,
      c31OfferRecovery: true,
    });
  });

  it.each(["T8160", "T8410", "T817L"])("uses the camera member for an opted-in %s still", async (model) => {
    const { camera, station, capture } = setup();
    jest.mocked(camera.getModel).mockReturnValue(model);
    jest.spyOn(camera, "getRawDevice").mockReturnValue({
      member: { admin_user_id: "camera-member" },
    } as ReturnType<Camera["getRawDevice"]>);
    const previousFlag = process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
    process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = "1";
    try {
      await capture();
      expect(station.runProRequest).toHaveBeenCalledWith("/test/helper.py", expect.any(Date), expect.any(Date), 1, {
        mode: "snapshot", cameraChannel: 7, nativeStill: true, cameraModel: model,
        cameraAdminUserId: "camera-member", cameraCommandAccount: "camera-member",
      });
    } finally {
      if (previousFlag === undefined) delete process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE;
      else process.env.BAIAMONTE_PRO_C31_NATIVE_LIVE = previousFlag;
    }
  });

  it("refuses a wrong station and a non-camera before starting a worker", async () => {
    const { camera, station, capture } = setup();
    jest.spyOn(camera, "getStationSerial").mockReturnValue("other");
    await expect(capture()).rejects.toThrow("attached");
    await expect(capture(Object.create(Device.prototype) as Device)).rejects.toThrow("attached");
    expect(station.runProRequest).not.toHaveBeenCalled();
  });
  it("refuses a watched or busy station without ending its operation", async () => {
    const { station, capture } = setup();
    station.isLiveStreaming.mockReturnValue(true);
    await expect(capture()).rejects.toThrow("busy");
    station.isLiveStreaming.mockReturnValue(false);
    station.proOperation = "event-index";
    await expect(capture()).rejects.toThrow("busy");
    expect(station.proOperation).toBe("event-index");
    expect(station.runProRequest).not.toHaveBeenCalled();
  });
  it("serializes captures until the first worker finishes", async () => {
    const { station, capture } = setup();
    let finish!: (value: ReturnType<typeof validPicture>) => void;
    station.runProRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const first = capture();
    await expect(capture()).rejects.toThrow("busy");
    finish(validPicture());
    await first;
    expect(station.runProRequest).toHaveBeenCalledTimes(1);
    expect(station.proOperation).toBe(undefined);
  });
  it("releases the station after failed workers and rejects old or non-image output", async () => {
    const { station, capture } = setup();
    station.runProRequest.mockRejectedValueOnce(new Error("worker failed"));
    await expect(capture()).rejects.toThrow("worker failed");
    expect(station.proOperation).toBe(undefined);
    const old = validPicture();
    old.data.snapshot.capturedAt = "2024-01-01T00:00:00Z";
    station.runProRequest.mockResolvedValueOnce(old);
    await expect(capture()).rejects.toThrow("validation");
    const bad = validPicture();
    bad.data.snapshot.data = Buffer.from("not jpeg").toString("base64");
    station.runProRequest.mockResolvedValueOnce(bad);
    await expect(capture()).rejects.toThrow("validation");
    expect(station.proOperation).toBe(undefined);
  });
});
