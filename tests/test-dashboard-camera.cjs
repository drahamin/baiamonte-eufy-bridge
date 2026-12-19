"use strict";

const { strict: assert } = require("node:assert");
const { mkdtemp, rename, rm, writeFile, utimes, symlink } = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { cameraOverview, isAdminIngress, readCachedSnapshot } = require("../eufy-mega-ws/dashboard/camera-overview.cjs");

test("camera snapshots require an administrator on the Supervisor ingress peer", () => {
  const request = (remoteAddress, groups, id = "test-user") => ({
    socket: { remoteAddress },
    headers: { "x-remote-user-id": id, "x-remote-user-groups": groups },
  });
  assert.equal(isAdminIngress(request("172.30.32.2", "system-admin")), true);
  assert.equal(isAdminIngress(request("::ffff:172.30.32.2", "system-users,system-admin")), true);
  for (const input of [
    request("127.0.0.1", "system-admin"),
    request("192.0.2.45", "system-admin"),
    request("172.30.32.2", "system-users"),
    request("172.30.32.2", "system-administrator"),
    request("172.30.32.2", "system-admin", ""),
  ]) {
    assert.equal(isAdminIngress(input), false);
  }
});

test("only retained image bytes of the selected cache revision are returned", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-snapshot-test-"));
  const start = new Date("2025-12-01T17:00:00.000Z");
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  try {
    const original = join(directory, "CAMERA001.img");
    await writeFile(original, pngSignature);
    await utimes(original, start, start);
    await symlink(original, join(directory, "CAMERA002.img"));
    await writeFile(join(directory, "CAMERA003.img"), "<svg/>");
    const result = await readCachedSnapshot(directory, "CAMERA001", start.getTime());
    assert.equal(result.contentType, "image/png");
    assert.deepEqual(result.bytes, pngSignature);
    assert.equal(await readCachedSnapshot(directory, "CAMERA001", start.getTime() + 1000), null);
    assert.equal(await readCachedSnapshot(directory, "CAMERA002", start.getTime()), null);
    assert.equal(await readCachedSnapshot(directory, "CAMERA003", start.getTime()), null);
    assert.equal(await readCachedSnapshot(directory, "../CAMERA001", start.getTime()), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recents list the eight latest caches and camera rows omit serial numbers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-camera-list-"));
  try {
    const cameras = new Map();
    const earliest = Date.parse("2025-12-01T17:00:00.000Z");
    for (let index = 0; index < 10; index++) {
      const serialNumber = "CAMERAS" + index;
      cameras.set(String(index), { serialNumber, name: "Camera " + index, model: "T8173" });
      if (index === 0) continue;
      const file = join(directory, serialNumber + ".img");
      await writeFile(file, Buffer.from([0xff, 0xd8, 0xff]));
      const time = new Date(earliest + index * 1000);
      await utimes(file, time, time);
    }
    const view = await cameraOverview(cameras, directory);
    assert.equal(view.cameras.length, 10);
    assert.equal(view.cameras[0].cachedAt, null);
    assert.deepEqual(view.recents.map(row => row.id), ["9", "8", "7", "6", "5", "4", "3", "2"]);
    assert.equal(view.recents.some(row => "serialNumber" in row), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


function dashboardSnapshotRecovery(fetch) {
  const html = readFileSync(join(__dirname, "../eufy-mega-ws/dashboard/index.html"), "utf8");
  const script = html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("content.addEventListener('error'"));
  return runInNewContext(script + "\nrecoverCachedSnapshot;", {
    fetch,
    document: {querySelector: () => ({}), createElement: () => ({})},
  });
}

function dashboardImage(id, cacheTime) {
  const stamp = {};
  const image = {
    isConnected: true,
    dataset: {cameraId: id, cacheTime: String(cacheTime)},
    closest: () => ({querySelector: () => stamp}),
    replaceWith(placeholder) { this.placeholder = placeholder; },
  };
  return {image, stamp};
}

test("a recent camera card recovers exactly once when its cache is replaced", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-snapshot-recovery-"));
  const serial = "CAMERA001";
  const id = "a".repeat(64);
  const camera = new Map([[id, {serialNumber: serial, name: "Garage", model: "T8419"}]]);
  const original = new Date("2026-12-19T15:58:08Z");
  const latest = new Date("2026-12-19T15:59:08Z");
  const originalImage = Buffer.from([0xff, 0xd8, 0xff, 1]);
  const latestImage = Buffer.from([0xff, 0xd8, 0xff, 2]);
  try {
    const cachedFile = join(directory, serial + ".img");
    await writeFile(cachedFile, originalImage);
    await utimes(cachedFile, original, original);
    const overview = await cameraOverview(camera, directory);
    const {image, stamp} = dashboardImage(overview.recents[0].id, Date.parse(overview.recents[0].cachedAt));
    const replacement = cachedFile + ".tmp";
    await writeFile(replacement, latestImage);
    await utimes(replacement, latest, latest);
    await rename(replacement, cachedFile);
    assert.equal(await readCachedSnapshot(directory, serial, original.getTime()), null);

    let reads = 0;
    const recover = dashboardSnapshotRecovery(async (endpoint) => {
      assert.equal(endpoint, "api/cameras");
      reads++;
      return {ok: true, json: () => cameraOverview(camera, directory)};
    });
    await recover(image);
    assert.equal(image.src, `api/cameras/${id}/snapshot?cached=${latest.getTime()}`);
    assert.equal(stamp.dateTime, latest.toISOString());
    assert.deepEqual((await readCachedSnapshot(directory, serial, Number(image.dataset.cacheTime))).bytes, latestImage);
    assert.equal(image.placeholder, undefined);

    await recover(image);
    assert.equal(image.placeholder.textContent, "Cached snapshot unavailable");
    assert.equal(reads, 1);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test("failed snapshots share a refresh without selecting a different camera or retrying an unchanged revision", async () => {
  const time = new Date("2026-12-19T15:58:08Z");
  const {image: stale} = dashboardImage("a".repeat(64), time.getTime());
  const {image: unchanged} = dashboardImage("b".repeat(64), time.getTime());
  let reads = 0;
  const recover = dashboardSnapshotRecovery(async () => {
    reads++;
    return {ok: true, json: async () => ({
      cameras: [{id: "b".repeat(64), cachedAt: time.toISOString()}, {id: "c".repeat(64), cachedAt: "2026-12-19T15:59:08Z"}],
      recents: [],
    })};
  });
  await Promise.all([recover(stale), recover(unchanged)]);
  assert.equal(reads, 1);
  for (const image of [stale, unchanged]) {
    assert.equal(image.src, undefined);
    assert.equal(image.placeholder.textContent, "Cached snapshot unavailable");
  }
});
