"use strict";

const { constants, promises: fs } = require("node:fs");
const { join } = require("node:path");

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isAdminIngress(request) {
  const peer = request.socket.remoteAddress;
  const id = request.headers["x-remote-user-id"];
  const groups = request.headers["x-remote-user-groups"];
  return (peer === "172.30.32.2" || peer === "::ffff:172.30.32.2")
    && typeof id === "string" && id.length > 0
    && typeof groups === "string" && groups.split(",").includes("system-admin");
}

function snapshotFile(directory, serial) {
  if (typeof serial !== "string" || !/^[A-Za-z0-9]{8,32}$/.test(serial)) return undefined;
  return join(directory, serial + ".img");
}

function usableSnapshot(stat) {
  return stat.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_BYTES;
}

async function cachedAt(directory, serial) {
  const file = snapshotFile(directory, serial);
  if (!file) return null;
  try {
    const stat = await fs.lstat(file);
    return usableSnapshot(stat) ? stat.mtime.toISOString() : null;
  } catch {
    return null;
  }
}

async function readCachedSnapshot(directory, serial, expectedTime) {
  const file = snapshotFile(directory, serial);
  if (!file) return null;
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!usableSnapshot(stat) || stat.mtime.getTime() !== expectedTime) return null;
    const bytes = Buffer.allocUnsafe(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return null;
    if (bytes.subarray(0, JPEG.length).equals(JPEG)) return { contentType: "image/jpeg", bytes };
    if (bytes.subarray(0, PNG.length).equals(PNG)) return { contentType: "image/png", bytes };
    if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
      return { contentType: "image/webp", bytes };
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function cameraOverview(cameras, directory) {
  const entries = await Promise.all([...cameras].map(async ([id, row]) => ({
    id,
    name: row.name,
    model: row.model,
    cachedAt: await cachedAt(directory, row.serialNumber),
  })));
  entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const recents = entries.filter(row => row.cachedAt)
    .sort((left, right) => right.cachedAt.localeCompare(left.cachedAt)).slice(0, 8);
  return { cameras: entries, recents };
}

module.exports = { isAdminIngress, readCachedSnapshot, cameraOverview };
