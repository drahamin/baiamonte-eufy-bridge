import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { createC31Motion } = await import(pathToFileURL(process.env.C31_TEST_MODULE ??
  new URL("../eufy-mega-ws/pro-events/native_c31_live.mjs", import.meta.url).pathname));

const route = {
  stationSn: "T9000Fixture",
  cameraModel: "T817L",
  cameraChannel: 8,
  cameraAdminUserId: "camera-owner",
  cameraCommandAccount: "camera-owner",
  nativeRtc: {},
};

function control(reply = Buffer.alloc(4)) {
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    peerResponded: false,
    moves: [],
    close() { this.emit("close"); },
    async command(cmd, body, target) {
      this.moves.push([cmd, JSON.parse(body).data.rotate_type, target]);
      return reply;
    },
  });
  return channel;
}

test("C31 holds the single step until the station's application channel responds", async () => {
  const channel = control();
  const stages = [];
  const motion = createC31Motion({}, route, {}, (stage) => stages.push(stage), () => channel);
  try {
    const step = motion.move(2);
    assert.deepEqual(channel.moves, []);
    channel.peerResponded = true;
    await step;
    await motion.move(1);
    assert.deepEqual(channel.moves, [[1700, 2, 8], [1700, 1, 8]]);
    assert.equal(stages.filter((stage) => stage === "ptz_control_opened").length, 1);
    assert.equal(stages.filter((stage) => stage === "ptz_reply_accepted").length, 2);
  } finally {
    motion.close();
  }
});

test("C31 sends no late step if the viewer closes while the control channel is opening", async () => {
  const channel = control();
  const stages = [];
  const motion = createC31Motion({}, route, {}, (stage) => stages.push(stage), () => channel);
  const step = motion.move(2);
  motion.close();
  channel.peerResponded = true;
  await assert.rejects(step, /did not reach/);
  assert.deepEqual(channel.moves, []);
  assert.ok(stages.includes("ptz_control_closed"));
});

test("C31 retires the control channel after a rejected step without replaying it", async () => {
  const channel = control(Buffer.from([1, 0, 0, 0]));
  channel.peerResponded = true;
  let closed = 0;
  channel.on("close", () => closed++);
  const stages = [];
  const motion = createC31Motion({}, route, {}, (stage) => stages.push(stage), () => channel);
  await assert.rejects(motion.move(2), /did not confirm/);
  assert.deepEqual(channel.moves, [[1700, 2, 8]]);
  assert.equal(closed, 1);
  motion.close();
  assert.equal(closed, 1);
  assert.ok(stages.includes("ptz_reply_rejected"));
});
