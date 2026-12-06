import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { EufySecurity } from "../eufysecurity";
import { PropertyName } from "../http/types";
import { DatabaseReturnCode } from "../p2p/types";
import { normalizeAicEventData, normalizeDatabaseLatestInfo } from "../p2p/session";

jest.mock("../logging", () => ({
  rootHTTPLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() },
  rootMainLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() },
  rootPushLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() },
  rootP2PLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() },
  rootMQTTLogger: { error: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), trace: jest.fn() },
  InternalLogger: {},
}));

describe("EufySecurity snapshot cache", () => {
  let cacheRoot: string;
  let security: EufySecurity;

  beforeEach(() => {
    cacheRoot = mkdtempSync(join(tmpdir(), "eufy-snapshot-test-"));
    security = Object.create(EufySecurity.prototype) as EufySecurity;
    Object.assign(security as unknown as Record<string, unknown>, {
      config: { snapshotCache: true, persistentDir: cacheRoot },
      SNAPSHOT_CACHE_MAX_BYTES: 10 * 1024 * 1024,
      latestSnapshotQueryAt: new Map(),
      latestSnapshotStationCursor: 0,
    });
  });

  it("retries silent connected stations fairly and revisits stable cover URLs without starting video", () => {
    const stations = Array.from({ length: 3 }, (_, i) => ({ getSerial: () => `station-${i}`,
      isConnected: () => true, isStationHomeBasePro: () => false, hasCommand: () => true,
      databaseQueryLatestInfo: jest.fn() }));
    const queue = jest.fn();
    Object.assign(security as any, { stations: Object.fromEntries(stations.map((s, i) => [i, s])),
      devices: { camera: { isCamera: () => true, hasProperty: () => true,
        getPropertyValue: () => "https://example.invalid/stable.jpg" } }, queueDashboardSnapshot: queue });
    (security as any).refreshStoredSnapshots();
    (security as any).refreshStoredSnapshots();
    expect(stations.map(s => s.databaseQueryLatestInfo.mock.calls.length)).toEqual([1, 1, 1]);
    expect(queue).toHaveBeenCalledTimes(2);
    (security as any).latestSnapshotQueryAt.clear();
    (security as any).refreshStoredSnapshots();
    expect(stations.reduce((n, s) => n + s.databaseQueryLatestInfo.mock.calls.length, 0)).toBe(5);
  });

  it("falls back on successful empty history once per shared budget, never on failed reads or Pro", () => {
    const station = { getSerial: () => "station", getModel: () => "T8030",
      isConnected: () => true, isStationHomeBasePro: () => false, hasCommand: () => true,
      databaseQueryLatestInfo: jest.fn() };
    const emit = jest.fn();
    Object.assign(security as any, { emit });
    (security as any).onStationDatabaseQueryLocal(station, 1, []);
    expect(station.databaseQueryLatestInfo).not.toHaveBeenCalled();
    (security as any).onStationDatabaseQueryLocal(station, DatabaseReturnCode.SUCCESSFUL, [{}]);
    expect(station.databaseQueryLatestInfo).not.toHaveBeenCalled();
    (security as any).onStationDatabaseQueryLocal(station, DatabaseReturnCode.SUCCESSFUL, []);
    (security as any).onStationDatabaseQueryByDate(station, DatabaseReturnCode.SUCCESSFUL, []);
    expect(station.databaseQueryLatestInfo).toHaveBeenCalledTimes(1);
    (security as any).queryStoredSnapshotLatest(station, Date.now() + 600_001);
    expect(station.databaseQueryLatestInfo).toHaveBeenCalledTimes(2);
    (security as any).latestSnapshotQueryAt.clear();
    station.isStationHomeBasePro = () => true;
    (security as any).onStationDatabaseQueryLocal(station, DatabaseReturnCode.SUCCESSFUL, []);
    expect(station.databaseQueryLatestInfo).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledTimes(5);
  });

  it("retains provider time for a latest-info crop without borrowing wrapper times", () => {
    const capturedAt = "2026-11-30T13:14:00.000Z";
    const rows = normalizeDatabaseLatestInfo([
      { device_sn: "camera", payload: { crop_hb3_path: "/event", start_utc: Date.parse(capturedAt) } },
      { device_sn: "other", payload: { start_utc: Date.parse(capturedAt), nested: { crop_hb3_path: "/old" } } },
      { device_sn: "undated", payload: { crop_hb3_path: "/no-date", update_time: Date.now() } },
    ]);
    expect(rows[0]).toMatchObject({ capturedAt, crop_local_path: "/event" });
    expect(rows[1]).not.toHaveProperty("capturedAt");
    expect(rows[2]).not.toHaveProperty("capturedAt");
  });

  it("hands the exact latest-info timestamp to the stored-image downloader", async () => {
    const queueDashboardSnapshot = jest.fn();
    const device = { hasProperty: () => true, updateProperty: jest.fn() };
    Object.assign(security as any, { emit: jest.fn(), getDevice: async () => device, queueDashboardSnapshot });
    (security as any).onStationDatabaseQueryLatest({ isStation: () => true, getSerial: () => "station" },
      DatabaseReturnCode.SUCCESSFUL, [{ device_sn: "camera", event_count: 1,
        crop_local_path: "/event", capturedAt: "2026-11-30T13:14:00.000Z" }]);
    await Promise.resolve();
    expect(queueDashboardSnapshot).toHaveBeenCalledWith(device, "/event", "2026-11-30T13:14:00.000Z", "homebase_event");
  });

  afterEach(() => {
    rmSync(cacheRoot, { recursive: true, force: true });
  });

  it("persists and restores the last JPEG snapshot", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0xff, 0xd9]);
    const sourceDevice = { getSerial: () => "T8210/unsafe" };

    (security as any).cacheSnapshot(sourceDevice, {
      data: jpeg,
      type: { ext: "jpg", mime: "image/jpeg" },
    });

    const cacheFile = join(cacheRoot, "snapshots", "T8210_unsafe.img");
    expect(readFileSync(cacheFile)).toEqual(jpeg);

    const restoredDevice = {
      getSerial: () => "T8210/unsafe",
      hasProperty: jest.fn().mockReturnValue(true),
      updateProperty: jest.fn(),
    };
    (security as any).restoreCachedSnapshot(restoredDevice);

    expect(restoredDevice.updateProperty).toHaveBeenCalledWith(
      PropertyName.DevicePicture,
      { data: jpeg, type: { ext: "jpg", mime: "image/jpeg" } },
      true
    );
  });

  it("does not restore a cache when the feature is disabled", () => {
    (security as any).config.snapshotCache = false;
    const device = {
      getSerial: () => "T8210",
      hasProperty: jest.fn(),
      updateProperty: jest.fn(),
    };

    (security as any).restoreCachedSnapshot(device);

    expect(device.hasProperty).not.toHaveBeenCalled();
    expect(device.updateProperty).not.toHaveBeenCalled();
  });

  it("does not persist non-image bytes", () => {
    const sourceDevice = { getSerial: () => "T8210" };

    (security as any).cacheSnapshot(sourceDevice, {
      data: Buffer.from("not an image"),
      type: { ext: "unknown", mime: "application/octet-stream" },
    });

    expect(existsSync(join(cacheRoot, "snapshots", "T8210.img"))).toBe(false);
  });

  it("ignores a null picture during device initialization", () => {
    const sourceDevice = { getSerial: () => "T8210" };

    expect(() => (security as any).cacheSnapshot(sourceDevice, null)).not.toThrow();
    expect(existsSync(join(cacheRoot, "snapshots", "T8210.img"))).toBe(false);
  });

  it("does not write an RTSP URL when the device does not expose that property", () => {
    const device = {
      getSerial: () => "T86P2",
      hasProperty: jest.fn().mockReturnValue(false),
      setCustomPropertyValue: jest.fn(),
    };

    expect(() =>
      (security as any).onDevicePropertyChanged(device, PropertyName.DeviceRTSPStream, false, false)
    ).not.toThrow();
    expect(device.setCustomPropertyValue).not.toHaveBeenCalled();
  });

  it("queues an initial HomeBase cover path without opening a stream", async () => {
    jest.useFakeTimers();
    const downloadImage = jest.fn();
    const station = {
      isConnected: jest.fn().mockReturnValue(true),
      hasCommand: jest.fn().mockReturnValue(true),
      downloadImage,
      getSerial: () => "station",
    };
    Object.assign(security as unknown as Record<string, unknown>, {
      dashboardSnapshotQueue: [],
      dashboardSnapshotActive: 0,
      dashboardSnapshotUrls: new Map(),
      dashboardSnapshotRequestedAt: new Map(),
      getStation: jest.fn().mockResolvedValue(station),
    });
    const device = {
      getSerial: () => "camera",
      getStationSerial: () => "station",
      getRawDevice: () => ({ cover_path: "/mnt/data/cover.jpg", cover_time: 0 }),
      hasProperty: jest.fn().mockReturnValue(true),
    };

    (security as any).queueDashboardSnapshot(device, "/mnt/data/cover.jpg");
    await jest.advanceTimersByTimeAsync(10_000);

    expect(downloadImage).toHaveBeenCalledWith("/mnt/data/cover.jpg", undefined);
    jest.useRealTimers();
  });


  it("retains the Pro event capture time on inline pictures without leaking inline bytes into AIC metadata", async () => {
    const captured = Date.now() - 60_000;
    const updateProperty = jest.fn();
    const device = { hasProperty: () => true, updateProperty };
    Object.assign(security as any, { getDevice: jest.fn().mockResolvedValue(device), queueDashboardSnapshot: jest.fn(), emit: jest.fn() });
    const event = { start_time_millis: captured, thumb_path: "/private/motion.jpg", thumb_data: Buffer.from([255, 216, 255, 217]).toString("base64") };
    (security as any).onStationDatabaseQueryAicEvents({ getSerial: () => "station" }, DatabaseReturnCode.SUCCESSFUL,
      { latest_updates: [{ device_sn: "camera", event }] });
    await Promise.resolve();
    expect(updateProperty).toHaveBeenCalledWith(PropertyName.DevicePicture, expect.objectContaining({
      capturedAt: new Date(captured).toISOString(), source: "homebase_pro_aic",
      data: Buffer.from([255, 216, 255, 217]),
    }), true);
    expect(event).not.toHaveProperty("thumb_data");
  });

  it("queues a newer provider cover behind a stable URL immediately", () => {
    jest.useFakeTimers();
    let captured = Date.now() - 60_000;
    Object.assign(security as any, { dashboardSnapshotQueue: [], dashboardSnapshotActive: 0,
      DASHBOARD_SNAPSHOT_REFRESH_MS: 25 * 60_000, dashboardSnapshotUrls: new Map(), dashboardSnapshotRequestedAt: new Map(), dashboardSnapshotTimer: 1 });
    const device = { getSerial: () => "camera", hasProperty: () => true,
      getRawDevice: () => ({ cover_path: "https://example.invalid/cover.jpg", cover_time: captured }) };
    (security as any).queueDashboardSnapshot(device, "https://example.invalid/cover.jpg");
    captured += 30_000;
    (security as any).queueDashboardSnapshot(device, "https://example.invalid/cover.jpg");
    expect((security as any).dashboardSnapshotQueue).toHaveLength(2);
    expect((security as any).dashboardSnapshotQueue[0].capturedAt).not.toEqual((security as any).dashboardSnapshotQueue[1].capturedAt);
    jest.useRealTimers();
  });

  it("carries local download capture evidence through asynchronous image-type detection", async () => {
    const proof = { capturedAt: new Date(Date.now() - 60_000).toISOString(), source: "cloud_cover" };
    const station = { consumeImageDownloadEvidence: jest.fn().mockReturnValue(proof) };
    const bytes = Buffer.from([255, 216, 255, 217]);
    const picture = await new Promise<any>((resolve) => {
      Object.assign(security as any, { _emitStationImageDownload: (_station: unknown, _file: string, value: unknown) => resolve(value) });
      (security as any).onStationImageDownload(station, "/local/cover.jpg", bytes);
    });
    expect(station.consumeImageDownloadEvidence).toHaveBeenCalledWith("/local/cover.jpg");
    expect(picture.capturedAt).toBe(proof.capturedAt);
    expect(picture.source).toBe(proof.source);
    expect(picture.data).toBe(bytes);
  });

  it.each([
    ["wrapper~https://example.invalid/cover.jpg", "https://example.invalid/cover.jpg"],
    ["https://example.invalid/~camera/cover.jpg", "https://example.invalid/~camera/cover.jpg"],
    ["/local/~camera/cover.jpg", "/local/~camera/cover.jpg"],
  ])("matches capture times without changing real tilde paths: %s", (rawPath, transportPath) => {
    const stamp = Date.now() - 60_000;
    Object.assign(security as any, { dashboardSnapshotQueue: [], dashboardSnapshotActive: 0,
      DASHBOARD_SNAPSHOT_REFRESH_MS: 25 * 60_000, dashboardSnapshotUrls: new Map(), dashboardSnapshotRequestedAt: new Map(), dashboardSnapshotTimer: 1 });
    const device = { getSerial: () => "camera", hasProperty: () => true,
      getRawDevice: () => ({ cover_path: rawPath, cover_time: stamp }) };
    (security as any).queueDashboardSnapshot(device, rawPath);
    (security as any).queueDashboardSnapshot(device, transportPath);
    expect((security as any).dashboardSnapshotQueue).toHaveLength(1);
    expect((security as any).dashboardSnapshotQueue[0]).toEqual(expect.objectContaining({
      value: transportPath, capturedAt: new Date(stamp).toISOString(),
    }));
  });

  it("matches local replies against app-wrapped picture paths", async () => {
    const bytes = Buffer.from([255, 216, 255, 217]);
    let update: (value: unknown) => void;
    const updated = new Promise((resolve) => { update = resolve; });
    const device = { getSerial: () => "camera", getPropertyValue: () => "wrapper~/local/cover.jpg",
      updateProperty: (_name: string, value: unknown) => update(value) };
    Object.assign(security as any, { getDevicesFromStation: jest.fn().mockResolvedValue([device]), emit: jest.fn() });
    (security as any)._emitStationImageDownload({ getSerial: () => "station" }, "/local/cover.jpg",
      { data: bytes, type: { ext: "jpg", mime: "image/jpeg" } });
    expect(await updated).toEqual(expect.objectContaining({ data: bytes }));
  });

  it("normalizes current and legacy HomeBase latest-cover record shapes", () => {
    expect(
      normalizeDatabaseLatestInfo([
        {
          device_sn: "camera-local",
          payload: { event_count: 2, crop_hb3_path: "/mnt/data/local.jpg", crop_cloud_path: "" },
        },
        {
          deviceSn: "camera-cloud",
          payload: JSON.stringify({ eventCount: 3, snapshot_cloud: "https://example.invalid/cloud.jpg" }),
        },
        {
          device_serial: "camera-new-local",
          result: { latest: { event_count: 4, thumbnail_path: "/mnt/data/new-local.jpg" } },
        },
      ])
    ).toEqual([
      { device_sn: "camera-local", event_count: 2, crop_local_path: "/mnt/data/local.jpg" },
      { device_sn: "camera-cloud", event_count: 3, crop_cloud_path: "https://example.invalid/cloud.jpg" },
      { device_sn: "camera-new-local", event_count: 4, crop_local_path: "/mnt/data/new-local.jpg" },
    ]);
  });

  it("does not emit empty or video-only HomeBase records as snapshots", () => {
    expect(
      normalizeDatabaseLatestInfo([
        { device_sn: "camera-empty", payload: { crop_hb3_path: "", crop_cloud_path: "" } },
        { device_sn: "camera-video", payload: { storage_path: "/mnt/data/video.zxvideo" } },
      ])
    ).toEqual([]);
  });

  it("normalizes the HomeBase Pro AIC collections and derives latest updates", () => {
    const result = normalizeAicEventData({
      record_list: JSON.stringify([
        { record_id: 1, device_sn: "camera-a", start_timestamp: 100, thumb_path: "/a.jpg" },
        { record_id: 2, device_sn: "camera-a", start_timestamp: 200, snapshot_cloud: "https://example.invalid/b.jpg" },
      ]),
      eventRecordList: JSON.stringify([{ record_id: 2, event_name: "person" }]),
      recordPictureList: [{ record_id: 2, detection_type: 2, crop_path: "/crop.jpg" }],
      evidenceRecordList: [{ record_id: 2, evidenceSummarize: "person seen" }],
      personBasicInfoList: [{ person_id: 42, name: "Alice", relation: "1" }],
    });

    expect(result.record_list).toHaveLength(2);
    expect(result.eventRecordList).toHaveLength(1);
    expect(result.recordPictureList).toHaveLength(1);
    expect(result.evidenceRecordList).toHaveLength(1);
    expect(result.personBasicInfoList).toEqual([{ person_id: 42, name: "Alice", relation: "1" }]);
    expect(result.latest_updates).toEqual([{ device_sn: "camera-a", event_count: 2, event: result.record_list[1] }]);
  });

  it("normalizes a HomeBase person roster table", () => {
    const result = normalizeAicEventData({
      data: [{ table_name: "person_basic_info", payload: [{ person_id: 9, name: "José", relation: "1" }] }],
    });

    expect(result.personBasicInfoList).toEqual([{ person_id: 9, name: "José", relation: "1" }]);
  });

  it("derives Pro latest updates from station channels when camera serials are omitted", () => {
    const result = normalizeAicEventData({
      record_list: [
        { record_id: 1, device_channel: "4", start_timestamp: 100, thumb_path: "/old.jpg" },
        { record_id: 2, deviceChannel: 4, start_timestamp: 200, snapshot_cloud: "https://example.invalid/new.jpg" },
      ],
    });

    expect(result.latest_updates).toEqual([{ channel: 4, event_count: 2, event: result.record_list[1] }]);
  });

  it("normalizes the current Mega event service recordList spelling", () => {
    const result = normalizeAicEventData({
      data: {
        recordList: [{ record_id: 3, device_sn: "camera-mega", start_time_millis: 300, thumb_path: "/mega.jpg" }],
        recordPictureList: [{ record_id: 3, crop_path: "/mega-crop.jpg" }],
      },
    });

    expect(result.record_list).toHaveLength(1);
    expect(result.recordPictureList).toHaveLength(1);
    expect(result.latest_updates[0]).toMatchObject({ device_sn: "camera-mega", event_count: 1 });
  });
});


it("selects the latest Pro image by UTC across a repeated daylight-saving hour", () => {
  const old = {record_id: 1, device_sn: "camera", start_utc: Date.parse("2026-10-25T00:50:00Z"), start_time: "2026-10-25 02:50:00"};
  const latest = {record_id: 2, device_sn: "camera", start_utc: Date.parse("2026-10-25T01:10:00Z"), start_time: "2026-10-25 02:10:00"};
  expect(normalizeAicEventData({record_list: [old, latest]}).latest_updates[0].event).toBe(latest);
  expect(normalizeAicEventData({record_list: [latest, old]}).latest_updates[0].event).toBe(latest);
});
