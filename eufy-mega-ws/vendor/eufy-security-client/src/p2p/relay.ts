/** SPDX-License-Identifier: Apache-2.0
 * PPCS relay discovery, adapted from mega-yfue/eufy-sdk PRs 474/665.
 * One connect owns this state machine and its timer; credentials never leave its UDP socket.
 */
import { isIP } from "net";
export interface RelayAddress {
  host: string;
  port: number;
}
type Send = (address: RelayAddress, type: number, payload: Buffer) => void;
const same = (a: RelayAddress, b: RelayAddress) => a.host === b.host && a.port === b.port;
function didBytes(did: string): Buffer {
  const parts = /^([^-]{1,8})-(\d{1,10})-([^-]{1,8})$/.exec(did);
  if (!parts || Number(parts[2]) > 0xffffffff) throw new Error("Invalid relay device identifier");
  const b = Buffer.alloc(20);
  b.write(parts[1], 0, 8);
  b.writeUInt32BE(Number(parts[2]), 8);
  b.write(parts[3], 12, 8);
  return b;
}
export function relayAddress(b: Buffer): RelayAddress | undefined {
  if (b.length < 16 || b.readUInt16BE(0) !== 2) return;
  const host = `${b[7]}.${b[6]}.${b[5]}.${b[4]}`,
    port = b.readUInt16LE(2);
  if (!port || !isIP(host) || b[7] === 0 || b[7] >= 224 || host === "255.255.255.255") return;
  return { host, port };
}
function addressBytes(a: RelayAddress): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt16BE(2);
  b.writeUInt16LE(a.port, 2);
  b.set(a.host.split(".").map(Number).reverse(), 4);
  return b;
}
export class PpcsRelay {
  private timer?: NodeJS.Timeout;
  private active = true;
  private accepted = false;
  private step: "list" | "hello" | "port" | "request" = "list";
  private relays: RelayAddress[] = [];
  private via?: RelayAddress;
  private origin?: RelayAddress;
  private mark?: number;
  private endpoints: RelayAddress[] = [];
  private readonly did: Buffer;
  constructor(
    private servers: RelayAddress[],
    did: string,
    private key: string,
    private send: Send
  ) {
    this.did = didBytes(did);
  }
  stop(): void {
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  getProgress(): "lookup_pending" | "lookup_acknowledged" | "relay_listed" | "relay_port_pending" | "relay_request_sent" {
    if (this.step === "request") return "relay_request_sent";
    if (this.step === "port") return "relay_port_pending";
    if (this.step === "hello") return "relay_listed";
    return this.accepted ? "lookup_acknowledged" : "lookup_pending";
  }
  private tick = (): void => {
    if (!this.active) return;
    if (this.step === "list")
      for (const a of this.servers)
        this.send(a, 0x6a, Buffer.concat([this.did, Buffer.from(this.key), Buffer.alloc(4)]));
    else if (this.step === "hello") for (const a of this.relays) this.send(a, 0x70, Buffer.alloc(0));
    else if (this.step === "port" && this.origin) this.send(this.origin, 0x72, Buffer.alloc(0));
    else if (this.via && this.mark !== undefined)
      for (const a of this.servers)
        this.send(
          a,
          0x80,
          Buffer.concat([
            this.did,
            addressBytes(this.via),
            Buffer.from([(this.mark >>> 24) & 255, (this.mark >>> 16) & 255, (this.mark >>> 8) & 255, this.mark & 255]),
          ])
        );
    this.timer = setTimeout(this.tick, 1000);
  };
  handle(msg: Buffer, sender: RelayAddress): "handled" | "ready" | undefined {
    const type = msg[1];
    if (![0x21, 0x69, 0x71, 0x73, 0x81, 0x82, 0x83, 0x84].includes(type)) return;
    if (!this.active || msg.length < 4 || msg.length !== 4 + msg.readUInt16BE(2)) return "handled";
    const cloud = this.servers.some((a) => same(a, sender));
    if (type === 0x21) {
      if (!this.accepted && cloud && msg.length >= 6 && msg.readUInt16LE(4) === 0) {
        this.accepted = true;
        this.timer = setTimeout(this.tick, 250);
      }
      return "handled";
    }
    if (!this.accepted && !(type === 0x82 && cloud)) return "handled";
    if (type === 0x69 && cloud && (this.step === "list" || this.step === "hello")) {
      if (msg.length < 8 || msg[4] > 16 || msg.length < 8 + msg[4] * 16) return "handled";
      for (let i = 0; i < msg[4]; i++) {
        const a = relayAddress(msg.subarray(8 + i * 16));
        if (a && this.relays.length < 16 && !this.relays.some((b) => same(a, b))) this.relays.push(a);
      }
      if (this.relays.length) this.step = "hello";
    } else if (type === 0x71 && this.step === "hello" && this.relays.some((a) => same(a, sender))) {
      this.origin = sender;
      this.step = "port";
    } else if (type === 0x73 && this.step === "port" && this.origin && same(this.origin, sender) && msg.length >= 10) {
      const port = msg.readUInt16BE(8);
      if (!port) return "handled";
      this.via = { host: sender.host, port };
      this.mark = msg.readUInt32BE(4);
      this.endpoints = [this.via];
      this.step = "request";
    } else if (type === 0x82 && cloud && msg.length >= 24) {
      const a = relayAddress(msg.subarray(4));
      if (!a) return "handled";
      this.accepted = true;
      this.step = "request";
      if (!this.endpoints.some((b) => same(a, b)) && this.endpoints.length < 16) this.endpoints.push(a);
      if (!this.endpoints.some((b) => same(a, b))) return "handled";
      const payload = Buffer.concat([msg.subarray(20, 24), this.did, Buffer.alloc(4)]);
      for (let i = 0; i < 4; i++) this.send(a, 0x83, payload);
    } else if (
      type === 0x84 &&
      this.step === "request" &&
      this.endpoints.some((a) => same(a, sender)) &&
      msg.length === 24 &&
      msg.subarray(4).equals(this.did)
    ) {
      this.stop();
      return "ready";
    }
    return "handled";
  }
}
