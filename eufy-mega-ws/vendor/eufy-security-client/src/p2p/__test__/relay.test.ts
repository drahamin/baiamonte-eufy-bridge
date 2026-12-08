import { createSocket, Socket } from "dgram";
import { PpcsRelay, relayAddress } from "../relay";
const cloud = { host: "192.0.2.1", port: 32100 },
  relay = { host: "192.0.2.2", port: 32100 },
  peer = { host: "192.0.2.2", port: 45678 };
function packet(t: number, b = Buffer.alloc(0)) {
  const h = Buffer.from([0xf1, t, 0, 0]);
  h.writeUInt16BE(b.length, 2);
  return Buffer.concat([h, b]);
}
function record(a = relay) {
  const b = Buffer.alloc(16);
  b.writeUInt16BE(2);
  b.writeUInt16LE(a.port, 2);
  b.set(a.host.split(".").map(Number).reverse(), 4);
  return b;
}
function did() {
  const b = Buffer.alloc(20);
  b.write("SYNTH");
  b.writeUInt32BE(1, 8);
  b.write("TEST", 12);
  return b;
}
describe("owned PPCS relay handshake", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  function setup() {
    const send = jest.fn();
    const r = new PpcsRelay([cloud], "SYNTH-000001-TEST", "0".repeat(20), send);
    return { r, send };
  }
  function accepted(r: PpcsRelay) {
    r.handle(packet(0x21, Buffer.alloc(4)), cloud);
    jest.advanceTimersByTime(250);
  }
  function advance(r: PpcsRelay) {
    accepted(r);
    r.handle(packet(0x69, Buffer.concat([Buffer.from([1, 0, 0, 0]), record()])), cloud);
    jest.advanceTimersByTime(1000);
    r.handle(packet(0x71), relay);
    jest.advanceTimersByTime(1000);
    const ack = Buffer.alloc(8);
    ack.writeUInt32BE(0x01020304);
    ack.writeUInt16BE(peer.port, 4);
    r.handle(packet(0x73, ack), relay);
    jest.advanceTimersByTime(1000);
  }
  it("starts only after accepted trusted lookup, within the next round", () => {
    const { r, send } = setup();
    jest.advanceTimersByTime(3000);
    expect(send).not.toHaveBeenCalled();
    r.handle(packet(0x21, Buffer.alloc(4)), relay);
    jest.advanceTimersByTime(1000);
    expect(send).not.toHaveBeenCalled();
    accepted(r);
    expect(send).toHaveBeenCalledWith(
      cloud,
      0x6a,
      Buffer.concat([did(), Buffer.from("0".repeat(20)), Buffer.alloc(4)])
    );
    r.stop();
  });
  it("completes the full handshake and uses relay request address and mark", () => {
    const { r, send } = setup();
    advance(r);
    expect(send).toHaveBeenCalledWith(relay, 0x70, Buffer.alloc(0));
    expect(send).toHaveBeenCalledWith(relay, 0x72, Buffer.alloc(0));
    expect(send).toHaveBeenCalledWith(cloud, 0x80, Buffer.concat([did(), record(peer), Buffer.from([1, 2, 3, 4])]));
    expect(r.handle(packet(0x84, did()), peer)).toBe("ready");
    const n = send.mock.calls.length;
    jest.advanceTimersByTime(5000);
    expect(send).toHaveBeenCalledTimes(n);
  });
  it("registers a cloud-announced relay with four handle packets, never hole-punches it", () => {
    const { r, send } = setup();
    advance(r);
    const a = { host: "192.0.2.3", port: 54321 },
      handle = Buffer.from([1, 2, 3, 4]);
    r.handle(packet(0x82, Buffer.concat([record(a), handle])), cloud);
    expect(send.mock.calls.filter((c) => c[1] === 0x83)).toHaveLength(4);
    expect(send).toHaveBeenCalledWith(a, 0x83, Buffer.concat([handle, did(), Buffer.alloc(4)]));
    expect(r.handle(packet(0x84, did()), a)).toBe("ready");
  });
  it("ignores unsolicited replies, wrong identities and malformed lengths", () => {
    const { r, send } = setup();
    advance(r);
    const n = send.mock.calls.length;
    expect(r.handle(packet(0x84, Buffer.alloc(20)), peer)).toBe("handled");
    expect(r.handle(packet(0x84, did()), cloud)).toBe("handled");
    r.handle(packet(0x82, Buffer.concat([record(), Buffer.alloc(4)])), peer);
    expect(send).toHaveBeenCalledTimes(n);
    const bad = packet(0x69, Buffer.alloc(1));
    bad[3] = 20;
    r.handle(bad, cloud);
    r.stop();
  });
  it("requires the listed sender for hello and port acknowledgements", () => {
    const { r, send } = setup();
    accepted(r);
    r.handle(packet(0x69, Buffer.concat([Buffer.from([1, 0, 0, 0]), record()])), cloud);
    r.handle(packet(0x71), peer);
    jest.advanceTimersByTime(1000);
    expect(send.mock.calls.some((c) => c[1] === 0x72)).toBe(false);
    r.stop();
  });
  it("cancels retries and rejects late readiness after direct connection or disposal", () => {
    const { r, send } = setup();
    advance(r);
    r.stop();
    const n = send.mock.calls.length;
    jest.advanceTimersByTime(10000);
    expect(send).toHaveBeenCalledTimes(n);
    expect(r.handle(packet(0x84, did()), peer)).toBe("handled");
  });
  it("accepts a trusted direct relay assignment without waiting for a list", () => {
    const { r, send } = setup();
    r.handle(packet(0x82, Buffer.concat([record(peer), Buffer.from([1, 2, 3, 4])])), cloud);
    expect(send.mock.calls.filter((c) => c[1] === 0x83)).toHaveLength(4);
    expect(r.handle(packet(0x84, did()), peer)).toBe("ready");
  });
  it("rejects bad records and caps relay amplification", () => {
    expect(relayAddress(Buffer.alloc(16))).toBeUndefined();
    const { r, send } = setup();
    accepted(r);
    r.handle(packet(0x69, Buffer.concat([Buffer.from([255, 0, 0, 0]), Buffer.alloc(16 * 255)])), cloud);
    jest.advanceTimersByTime(1000);
    expect(send.mock.calls.some((c) => c[1] === 0x70)).toBe(false);
    r.stop();
  });
});

it("exchanges the complete relay handshake over real loopback UDP sockets", async () => {
  jest.useRealTimers();
  const sockets: Socket[] = [];
  async function peer() {
    const s = createSocket("udp4");
    sockets.push(s);
    await new Promise<void>((resolve) => s.bind(0, "127.0.0.1", resolve));
    return s;
  }
  const cloudSocket = await peer(),
    relaySocket = await peer(),
    client = await peer();
  const address = (s: Socket) => ({ host: "127.0.0.1", port: (s.address() as { port: number }).port });
  const cloudAddress = address(cloudSocket),
    relayAddress = address(relaySocket);
  const send = (a: { host: string; port: number }, t: number, p: Buffer) => client.send(packet(t, p), a.port, a.host);
  const owned = new PpcsRelay([cloudAddress], "SYNTH-000001-TEST", "0".repeat(20), send);
  let resolveReady: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  client.on("message", (m, a) => {
    if (owned.handle(m, { host: a.address, port: a.port }) === "ready") resolveReady();
  });
  const reply = (s: Socket, t: number, p: Buffer, a: { port: number; address: string }) =>
    s.send(packet(t, p), a.port, a.address);
  cloudSocket.on("message", (m, a) => {
    if (m[1] === 0x6a) reply(cloudSocket, 0x69, Buffer.concat([Buffer.from([1, 0, 0, 0]), record(relayAddress)]), a);
    if (m[1] === 0x80) {
      expect(m.subarray(4, 24)).toEqual(did());
      expect(m.subarray(24, 40)).toEqual(record(relayAddress));
      reply(relaySocket, 0x84, did(), a);
    }
  });
  relaySocket.on("message", (m, a) => {
    if (m[1] === 0x70) reply(relaySocket, 0x71, Buffer.alloc(0), a);
    if (m[1] === 0x72) {
      const b = Buffer.alloc(8);
      b.writeUInt32BE(0x01020304);
      b.writeUInt16BE(relayAddress.port, 4);
      reply(relaySocket, 0x73, b, a);
    }
  });
  const timeout = setTimeout(() => resolveReady(), 6000);
  try {
    owned.handle(packet(0x21, Buffer.alloc(4)), cloudAddress);
    await ready;
    expect((owned as any).active).toBe(false);
  } finally {
    clearTimeout(timeout);
    owned.stop();
    for (const s of sockets) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}, 10000);
