import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { readS100Recording, selectS100Recording, validateS100Media } from "../s100-recording-reader.js";

const fake = vi.hoisted(() => ({
  connect: vi.fn(),
  close: vi.fn(),
  query: vi.fn(),
  receive: vi.fn(),
  decode: vi.fn(),
}));

vi.mock("../p2p-session.js", async (load) => ({
  ...(await load<typeof import("../p2p-session.js")>()),
  P2PSession: class extends EventEmitter {
    connect() {
      fake.connect();
      this.emit("connect");
      return Promise.resolve();
    }
    close = fake.close;
    queryRecordPage = fake.query;
  },
}));
vi.mock("../recording-download.js", async (load) => ({
  ...(await load<typeof import("../recording-download.js")>()),
  receiveRecording: fake.receive,
  decodeRecording: fake.decode,
}));

const serial = "T84A1SYNTHETIC123";
const path = "/user_data/Camera00/20261218110000.dat";
const row = {
  device_sn: serial,
  station_sn: serial,
  storage_path: path,
  start_time: "20261218110000",
  end_time: "20261218110010",
  cipher_id: 0,
};
const table = (...payload: unknown[]) => [{ table_name: "history_record_info", payload }];
const peer = {
  serial,
  parentSerial: serial,
  p2pDid: "SYNTHETIC-123456-SDK",
  appConnection: "",
  dskKey: "synthetic",
  signedInUserId: "owner",
  ownerId: "owner",
  resolveCipherKey: async () => undefined,
};
const media = {
  codec: "h264" as const,
  video: Buffer.from([1]),
  frames: 150,
  missingFrames: 0,
  fps: 15,
  maxPictureGapMs: 67,
  durationMs: 9933,
};

describe("standalone S100 saved recording", () => {
  it("requires an exact, finalized, unambiguous camera record", () => {
    expect(selectS100Recording(table(row), serial, path).durationMs).toBe(10000);
    for (const rows of [
      table(row, row),
      table({ ...row, device_sn: "another-camera" }),
      table({ ...row, station_sn: "another-station" }),
      table({ ...row, end_time: "20261232110010" }),
      table({ ...row, end_time: row.start_time }),
    ])
      expect(() => selectS100Recording(rows, serial, path)).toThrow();
  });

  it("rejects short or gapped clips even if the missing-frame counter is zero", () => {
    expect(() => validateS100Media(media, 10000)).not.toThrow();
    for (const changes of [
      { maxPictureGapMs: 133 },
      { maxPictureGapMs: undefined },
      { durationMs: 8600 },
      { durationMs: NaN },
      { codec: "h265" as const },
    ])
      expect(() => validateS100Media({ ...media, ...changes }, 10000)).toThrow();
  });

  it("rejects a shared camera, a different parent, or wrong channel before connecting", async () => {
    fake.connect.mockClear();
    await expect(readS100Recording({ ...peer, ownerId: "someone-else" }, { day: "20261218", path })).rejects.toThrow();
    await expect(readS100Recording({ ...peer, parentSerial: "other" }, { day: "20261218", path })).rejects.toThrow();
    await expect(readS100Recording(peer, { day: "20261218", path: path.replace("00/", "01/") })).rejects.toThrow();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it("uses only the authenticated catalog path and closes after success or catalog rejection", async () => {
    fake.close.mockResolvedValue(undefined).mockClear();
    fake.receive.mockClear();
    fake.query.mockResolvedValueOnce(table(row)).mockResolvedValueOnce(table({ ...row, device_sn: "other" }));
    const reply = Buffer.alloc(36);
    reply.write("0123456789", 4, "ascii");
    fake.receive.mockReturnValue({ frames: Promise.resolve([]), reply: Promise.resolve(reply) });
    fake.decode.mockReturnValue(media);
    await expect(readS100Recording(peer, { day: "20261218", path })).resolves.toMatchObject({ clip: media });
    await expect(readS100Recording(peer, { day: "20261218", path })).rejects.toThrow("Could not retrieve");
    expect(fake.query).toHaveBeenCalledWith({
      accountId: "owner",
      startDate: "20261218",
      endDate: "20261219",
      count: 50,
    });
    expect(fake.receive).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ path, channel: 0 }),
    );
    expect(fake.close).toHaveBeenCalledTimes(2);
  });
});
