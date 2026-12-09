import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standaloneRecordingRoute, withStandaloneRecording } from "../standalone-recording";

const peer = {
  stationSerial: "T8171SYNTHETIC", p2pDid: "synthetic-peer", appConnection: "synthetic-route",
  dskKey: "synthetic-key", accountId: "synthetic-account", resolveCipherKey: async () => undefined,
};

it("admits only a standalone E30 with its exact own-camera filter", () => {
  expect(standaloneRecordingRoute("T8171", "one", ["one"])).toBe(true);
  expect(standaloneRecordingRoute("T8134", "one", ["one"])).toBe(false);
  expect(standaloneRecordingRoute("T8171", "one", ["two"])).toBe(false);
  expect(standaloneRecordingRoute("T8171", "one", ["one", "two"])).toBe(false);
});

it("runs the reader in recording control mode and drains its session even when the read fails", async () => {
  const folder = mkdtempSync(join(tmpdir(), "eufy-recording-test-"));
  const filename = join(folder, "reader.cjs");
  const previous = process.env.BAIAMONTE_STANDALONE_RECORDING_MODULE;
  try {
    writeFileSync(filename, `
      const fs = require('node:fs');
      exports.FirstPartyPpcsSession = class {
        constructor(options) {
          if (options.purpose !== 'control' || options.channel !== 0 || options.homeBaseAttached ||
              options.stationSerial !== 'T8171SYNTHETIC') throw Error('Invalid session options');
          this.output = { resume() {} };
        }
        async start() {}
        close() { fs.writeFileSync(__filename + '.closed', 'closed'); }
        async waitUntilClosed() { if (!fs.existsSync(__filename + '.closed')) throw Error('Not closed'); }
      };
    `);
    process.env.BAIAMONTE_STANDALONE_RECORDING_MODULE = filename;
    await expect(withStandaloneRecording(peer, async () => {
      throw new Error("Read failed");
    })).rejects.toThrow("Read failed");
    expect(existsSync(filename + ".closed")).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.BAIAMONTE_STANDALONE_RECORDING_MODULE;
    else process.env.BAIAMONTE_STANDALONE_RECORDING_MODULE = previous;
    rmSync(folder, { recursive: true, force: true });
  }
});
