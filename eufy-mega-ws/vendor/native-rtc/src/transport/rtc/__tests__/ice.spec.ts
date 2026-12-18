import { afterEach, describe, expect, it, vi } from "vitest";
import { createSocket, Socket } from "node:dgram";
import { once } from "node:events";
import { callBody } from "../call.js";
import { priv1 } from "../data-channel.js";
import { IceAgent, pmIce } from "../ice.js";
import {
  parseRtcDatagram,
  rtcDecrypt,
  rtcEncrypt,
  rtcHeader,
  rtcPacket,
  wrapRtcPacket,
  type RtcPacket,
} from "../packet.js";
import { RtcSignalClient } from "../signal-client.js";
import {
  Attr,
  Stun,
  decodeStun,
  encodeStun,
  longTermKey,
  readXorAddress,
  stunIntegrity,
  u32,
  xorAddress,
} from "../stun.js";

vi.mock("node:dns/promises", () => ({
  lookup: (host: string) =>
    host.includes(".google.") ? Promise.reject(new Error("offline")) : Promise.resolve({ address: host }),
}));
vi.mock("node:os", async (orig) => ({
  ...(await orig<typeof import("node:os")>()),
  networkInterfaces: () => ({ lo: [{ family: "IPv4", internal: false, address: "127.0.0.1" }] }),
}));

const SN = "T8000P0000000000";
const KEY = "0123456789abcdef";
const TS = 1_700_000_000;
const strip = (b: Buffer) => b.toString("latin1").replace(/\0+$/, "");
const closers: (() => void)[] = [];
afterEach(() => {
  closers.splice(0).forEach((c) => c());
  vi.restoreAllMocks();
});

describe("IceAgent TURN", () => {
  it.each([false, true])("allocates TURN, confirms permission and receives relay data (late grant: %s)", async (lateGrant) => {
    const server = createSocket("udp4");
    await new Promise<void>((r) => server.bind(0, "127.0.0.1", r));
    closers.push(() => server.close());
    const key = longTermKey("user", "realm", "pass");
    const seen: number[] = [];
    let permitAttempts = 0;
    server.on("message", (msg, from) => {
      const m = decodeStun(msg)!;
      const reply = (type: number, attrs: [number, Buffer][], k?: Buffer) =>
        server.send(encodeStun(type, m.id, attrs, k), from.port, from.address);
      if (!m.integrity) {
        seen.push(401);
        return reply(Stun.ALLOCATE | 0x110, [
          [Attr.ERROR, Buffer.from([0, 0, 4, 1])],
          [Attr.REALM, Buffer.from("realm")],
          [Attr.NONCE, Buffer.from("n1")],
        ]);
      }
      expect(m.attrs.get(Attr.USERNAME)!.toString()).toBe("user");
      expect(stunIntegrity(m, key)).toBe(true);
      seen.push(m.type);
      if (m.type === Stun.ALLOCATE)
        reply(
          Stun.ALLOCATE | Stun.SUCCESS,
          [
            [Attr.RELAYED, xorAddress({ address: "192.0.2.50", port: 49152 })],
            [Attr.MAPPED, xorAddress({ address: "192.0.2.60", port: 40000 })],
            [Attr.LIFETIME, u32(600)],
          ],
          key,
        );
      else if (m.type === Stun.CREATE_PERMISSION) {
        expect(readXorAddress(m.attrs.get(Attr.PEER))?.address).toBe("192.0.2.70");
        if (++permitAttempts === 1 && lateGrant) {
          return reply(Stun.CREATE_PERMISSION | Stun.CLASS, [[Attr.ERROR, Buffer.from([0, 0, 5, 0])]], key);
        }
        reply(Stun.CREATE_PERMISSION | Stun.SUCCESS, [], key);
        const rtp = Buffer.from([0x80, 0x61, 0, 1]);
        const peer = xorAddress({ address: "192.0.2.70", port: 5000 });
        server.send(
          encodeStun(Stun.DATA, m.id, [
            [Attr.PEER, peer],
            [Attr.DATA, rtp],
          ]),
          from.port,
          from.address,
        );
      }
    });
    const agent = new IceAgent("abcd", "0123456789012345678901", false, lateGrant);
    closers.push(() => agent.close());
    const turn = { host: "127.0.0.1", port: server.address().port, user: "user", password: "pass" };
    if (!lateGrant) agent.acceptTurn(turn);
    const diagnostic = vi.fn();
    agent.on("diagnostic", diagnostic);
    const candidates: string[] = [];
    agent.on("candidate", (c) => candidates.push(c));
    await agent.start("peer", "p".repeat(22));
    if (lateGrant) {
      agent.acceptTurn(turn);
      agent.acceptTurn(turn);
      await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledWith("turn_allocated"));
    }
    expect(candidates.at(-1)).toMatch(/ 192\.0\.2\.50 49152 typ relay raddr 192\.0\.2\.60 rport 40000$/);
    (agent as unknown as {selected:unknown}).selected={remote:{address:"192.0.2.70",port:5000},relay:true};
    const data = once(agent, "data");
    agent.addRemoteCandidate("candidate:1 1 udp 2122260223 192.0.2.70 5000 typ host");
    expect((await data)[0]).toEqual(Buffer.from([0x80, 0x61, 0, 1]));
    await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledWith("turn_permission_ready"));
    if (lateGrant) expect(diagnostic).toHaveBeenCalledWith("turn_permission_failed");
    expect(seen).toEqual([401, Stun.ALLOCATE, Stun.CREATE_PERMISSION,
      ...(lateGrant ? [Stun.CREATE_PERMISSION] : [])]);
  });
});

describe("pmIce", () => {
  it("answers the station sdp where the station sends one, trades candidates by INFO, connects to a loopback peer and ends the CALL repeat", async () => {
    const sent: { socket: Socket; p: RtcPacket }[] = [];
    const send = Socket.prototype.send;
    vi.spyOn(Socket.prototype, "send").mockImplementation(function (this: Socket, msg: unknown, ...rest: unknown[]) {
      const p = parseRtcDatagram(msg as Buffer);
      if (p) sent.push({ socket: this, p });
      else (send as (...a: unknown[]) => void).apply(this, [msg, ...rest]);
    } as never);
    const client = new RtcSignalClient({ sn: SN, did: "XXXXXXX-000000-XXXXX", lic: "AAAAAA", host: "127.0.0.1" });
    client.sessionKey = KEY;
    closers.push(() => client.close());
    const call = client.call(6);
    const agent = pmIce(client, call, false);
    const peer = new IceAgent("peer", "q".repeat(22));
    closers.push(
      () => agent.close(),
      () => peer.close(),
    );

    const station = (json: object) => {
      const h = rtcHeader({ kind: 4, sn: SN, seq: 42, route: 9, ts: TS });
      h[18] = 1;
      const body = callBody(call.uuid, "station", rtcEncrypt(Buffer.from(JSON.stringify(json)), KEY, TS));
      sent[0]!.socket.emit("message", wrapRtcPacket(rtcPacket(h, 7, body)));
    };
    const infos = () =>
      sent
        .filter((s) => s.p.header.readUInt16LE(4) === 4 && s.p.header[14] === 0)
        .map(({ p }) => ({
          b44: p.header[44],
          json: JSON.parse(strip(rtcDecrypt(p.body.subarray(76), KEY, p.header.readUInt32LE(8)))) as Record<
            string,
            string
          >,
        }));

    peer.on("candidate", (c) => station({ candidate: c }));
    station({ sdp: JSON.stringify({ "ice-u": "a=ice-ufrag:peer", "ice-p": `a=ice-pwd:${"q".repeat(22)}` }) });
    const connected = once(agent, "connected");
    await vi.waitFor(() => expect(infos().length).toBeGreaterThan(1));
    const [answer, cand] = infos();
    const lines = JSON.parse(answer!.json.sdp!) as Record<string, string>;
    expect([answer!.b44, Object.keys(lines)]).toEqual([0, ["ice-ufrag", "ice-pwd", "ssrc-cname"]]);
    expect([lines["ice-ufrag"], lines["ice-pwd"]]).toEqual([`a=ice-ufrag:${call.ufrag}\r`, `a=ice-pwd:${call.pwd}\r`]);
    expect(lines["ssrc-cname"]).toMatch(new RegExp(`^a=ssrc:${call.audio} cname:[A-Za-z0-9+/]{16}\\r$`));
    expect(cand!.b44).toBe(1);
    expect(cand!.json.candidate).toMatch(/^candidate:\d+ 1 udp \d+ 127\.0\.0\.1 \d+ typ host$/);
    peer.addRemoteCandidate(cand!.json.candidate!);
    await peer.start(call.ufrag, call.pwd);
    await connected;
    const calls = () => sent.filter((s) => s.p.header.readUInt16LE(4) === 2).length;
    const before = calls();
    await new Promise((r) => setTimeout(r, 1100));
    expect(calls()).toBe(before);
    expect(before).toBeLessThan(10);
  });
});

describe("pmIce on the station's own answer", () => {
  it("takes a CALL 200 with no Trying and candidate-only INFOs as the remote description under the call's own credentials, and sends no sdp", async () => {
    const sent: { socket: Socket; p: RtcPacket }[] = [];
    const send = Socket.prototype.send;
    vi.spyOn(Socket.prototype, "send").mockImplementation(function (this: Socket, msg: unknown, ...rest: unknown[]) {
      const p = parseRtcDatagram(msg as Buffer);
      if (p) sent.push({ socket: this, p });
      else (send as (...a: unknown[]) => void).apply(this, [msg, ...rest]);
    } as never);
    const client = new RtcSignalClient({ sn: SN, did: "XXXXXXX-000000-XXXXX", lic: "AAAAAA", host: "127.0.0.1" });
    client.sessionKey = KEY;
    closers.push(() => client.close());
    const call = client.call(6);
    const agent = pmIce(client, call);
    const peer = new IceAgent(call.ufrag, call.pwd);
    closers.push(
      () => agent.close(),
      () => peer.close(),
    );
    const station = (kind: number, status: number, json: object) => {
      const h = rtcHeader({ kind, sn: SN, seq: 42, route: 9, ts: TS });
      h[14] = status ? 1 : 0;
      h.writeUInt16LE(status, 16);
      h[18] = 1;
      const body = callBody(call.uuid, "station", rtcEncrypt(Buffer.from(JSON.stringify(json)), KEY, TS));
      sent[0]!.socket.emit("message", wrapRtcPacket(rtcPacket(h, 7, body)));
    };
    const infos = () =>
      sent
        .filter((s) => s.p.header.readUInt16LE(4) === 4 && s.p.header[14] === 0)
        .map(({ p }) => JSON.parse(strip(rtcDecrypt(p.body.subarray(76), KEY, p.header.readUInt32LE(8)))) as object);

    peer.on("candidate", (c) => station(4, 0, { candidate: c }));
    station(2, 200, {
      account: "0".repeat(32),
      addr: "192.0.2.20",
      call_type: "scall",
      eufy_app_id: "0123456789abcdef",
      eufy_from_contact: "station",
      eufy_network_type: 1,
      eufy_p2p_type: "priv_p2p",
      eufy_video_format: 0,
      ftv: 20,
      port: 50000,
      sdp_info: Buffer.alloc(86).toString("base64"),
      srflx: "192.0.2.21",
      turn: {},
    });
    const connected = once(agent, "connected");
    await vi.waitFor(() => expect(infos().length).toBeGreaterThan(0));
    const [cand] = infos() as [{ candidate: string }];
    peer.addRemoteCandidate(cand.candidate);
    await peer.start(call.ufrag, call.pwd);
    await connected;
    expect(infos().every((i) => !("sdp" in i))).toBe(true);
  });
});

describe("priv1", () => {
  it("trades file_candidate INFOs until acked, sends the local sdp, connects as ICE-controlling and nominates", async () => {
    const sent: { socket: Socket; p: RtcPacket }[] = [];
    const send = Socket.prototype.send;
    vi.spyOn(Socket.prototype, "send").mockImplementation(function (this: Socket, msg: unknown, ...rest: unknown[]) {
      const p = parseRtcDatagram(msg as Buffer);
      if (p) sent.push({ socket: this, p });
      else (send as (...a: unknown[]) => void).apply(this, [msg, ...rest]);
    } as never);
    const client = new RtcSignalClient({ sn: SN, did: "XXXXXXX-000000-XXXXX", lic: "AAAAAA", host: "127.0.0.1" });
    client.sessionKey = KEY;
    const channel = priv1(client, { sn: SN, version: 1, flag: 3 });
    const uuid = sent[0]!.p.body.toString("latin1", 6, 42);
    const station = (kind: number, json: object, status = 0) => {
      const h = rtcHeader({ kind, sn: SN, seq: 42, route: 9, ts: TS });
      h[18] = 1;
      if (status) {
        h[14] = 1;
        h.writeUInt16LE(status, 16);
      }
      const text = Buffer.from(
        kind === 4 && status ? Buffer.from(JSON.stringify(json)).toString("base64") : JSON.stringify(json),
      );
      sent[0]!.socket.emit(
        "message",
        wrapRtcPacket(rtcPacket(h, 7, callBody(uuid, "station", rtcEncrypt(text, KEY, TS)))),
      );
    };
    const infos = () =>
      sent
        .filter((x) => x.p.header.readUInt16LE(4) === 4 && x.p.header[14] === 0)
        .map(
          ({ p }) =>
            JSON.parse(strip(rtcDecrypt(p.body.subarray(76), KEY, p.header.readUInt32LE(8)))) as Record<
              string,
              string | number
            >,
        );
    closers.push(
      () => channel.close(),
      () => client.close(),
    );
    station(2, {}, 200);
    await vi.waitFor(() => expect(infos().some((i) => "sdp" in i)).toBe(true));
    const cand = infos().find((i) => "file_candidate" in i)!;
    expect(cand).toEqual({
      file_candidate: expect.stringMatching(/^a=candidate:1 1 UDP 2122317823 127\.0\.0\.1 \d+ typ host$/),
      file_candidate_num: 0,
    });
    const sdp = String(infos().find((i) => "sdp" in i)!.sdp);
    const [, ufrag, pwd] = /^a=ice-ufrag:(.+)\r\na=ice-pwd:(.+)\r\n/.exec(sdp)!;
    expect(sdp).toBe(
      `a=ice-ufrag:${ufrag}\r\na=ice-pwd:${pwd}\r\n${cand.file_candidate}\r\na=end-of-candidates\r\na=ice-options:ice2\r\n`,
    );
    await vi.waitFor(() => expect(infos().filter((i) => i.file_candidate_num === 0).length).toBeGreaterThan(1));
    station(4, { file_candidate_num: 0 }, 200);
    const acked = infos().length;
    const peer = new IceAgent(ufrag!, pwd!);
    closers.push(() => peer.close());
    const checks: Buffer[] = [];
    const roles = new Set<string>();
    (peer as unknown as { socket: Socket }).socket.on("message", (m) => {
      const a = decodeStun(m)?.attrs;
      if (a?.has(Attr.CONTROLLING)) roles.add(a.has(Attr.USE_CANDIDATE) ? "nominate" : "check");
    });
    peer.on("data", (d) => void (d.length === 4 && checks.push(d)));
    peer.on("candidate", (c) => station(4, { file_candidate: c, file_candidate_num: 0 }));
    peer.addRemoteCandidate(String(cand.file_candidate));
    await peer.start(ufrag!, pwd!);
    await vi.waitFor(() => expect(channel.connected).toBe(true));
    await vi.waitFor(() => expect(checks.length).toBe(5));
    expect(checks.every((d) => d.equals(Buffer.from([0xef, 0xbe, 0, 0])))).toBe(true);
    await vi.waitFor(() => expect([...roles].sort()).toEqual(["check", "nominate"]));
    expect(infos().filter((i) => "file_candidate" in i)).toHaveLength(acked - 1);
  });
});

it("rejects application packets from an unselected ICE endpoint",()=>{
 const agent=new IceAgent("self","s".repeat(22));
 const data=vi.fn(),rejected=vi.fn();agent.on("data",data).on("diagnostic",rejected);
 const inside=agent as unknown as {selected:unknown;onPeer:(b:Buffer,p:unknown)=>void};
 const pair={remote:{address:"192.0.2.7",port:5000},relay:false};
 inside.onPeer(Buffer.from("not-stun"),pair);expect(data).not.toHaveBeenCalled();
 inside.selected=pair;inside.onPeer(Buffer.from("not-stun"),{remote:{address:"192.0.2.8",port:5000},relay:false});expect(data).not.toHaveBeenCalled();
 inside.onPeer(Buffer.from("valid-peer"),pair);expect(data).toHaveBeenCalledOnce();expect(rejected).toHaveBeenCalledTimes(2);
 agent.close();
});


it("resolves two authenticated controlling agents without weakening peer checks", async()=>{
 const a=new IceAgent("aaaa","a".repeat(22),true), b=new IceAgent("bbbb","b".repeat(22),true);
 closers.push(()=>a.close(),()=>b.close());
 const stateA=a as unknown as {tie:Buffer;controlling:boolean},stateB=b as unknown as {tie:Buffer;controlling:boolean};
 stateA.tie.fill(0x11);stateB.tie.fill(0x22);
 a.on("candidate",c=>b.addRemoteCandidate(c));b.on("candidate",c=>a.addRemoteCandidate(c));
 await Promise.all([a.start("bbbb","b".repeat(22)),b.start("aaaa","a".repeat(22))]);
 await vi.waitFor(()=>{expect(a.connected).toBe(true);expect(b.connected).toBe(true);});
 expect(stateA.controlling).toBe(false);expect(stateB.controlling).toBe(true);
});

it("does not switch ICE roles for a forged conflict request",()=>{
 const agent=new IceAgent("self","s".repeat(22),true);closers.push(()=>agent.close());
 const inside=agent as unknown as {controlling:boolean;onPeer:(b:Buffer,p:unknown)=>void};
 const request=encodeStun(Stun.BINDING,Buffer.alloc(12),[[Attr.USERNAME,Buffer.from("self:peer")],[Attr.CONTROLLING,Buffer.alloc(8,255)]],Buffer.from("wrong-password"),true);
 inside.onPeer(request,{remote:{address:"192.0.2.7",port:5000},relay:false});
 expect(inside.controlling).toBe(true);expect(agent.connected).toBe(false);
});


it.each([false,true])("only an authenticated matching 487 can reverse the ICE role (valid=%s)",valid=>{
 const agent=new IceAgent("self","s".repeat(22),true);closers.push(()=>agent.close());
 const inside=agent as unknown as {controlling:boolean;remote:unknown;checks:Map<string,unknown>;checkRoles:Map<string,boolean>;sendVia:(pair:unknown,b:Buffer)=>void;onPeer:(b:Buffer,p:unknown)=>void};
 const pair={remote:{address:"127.0.0.1",port:5000},relay:false},id=Buffer.alloc(12,7);
 inside.remote={ufrag:"peer",pwd:"p".repeat(22)};inside.checks.set(id.toString("hex"),pair);inside.checkRoles.set(id.toString("hex"),true);
 const sent=vi.spyOn(inside,"sendVia").mockImplementation(()=>{});
 const response=encodeStun(Stun.BINDING|Stun.CLASS,id,[[Attr.ERROR,Buffer.from([0,0,4,87])]],Buffer.from(valid?"p".repeat(22):"invalid"),true);
 inside.onPeer(response,pair);
 expect(inside.controlling).toBe(!valid);expect(sent).toHaveBeenCalledTimes(valid?1:0);expect(agent.connected).toBe(false);
});


it("keeps candidate discovery alive if the OS refuses the native receive buffer",async()=>{
 vi.spyOn(Socket.prototype,"setRecvBufferSize").mockImplementation(()=>{throw new Error("denied");});
 const agent=new IceAgent("self","s".repeat(22),true);closers.push(()=>agent.close());
 const diagnostic=vi.fn(),candidate=vi.fn();agent.on("diagnostic",diagnostic).on("candidate",candidate);
 await expect(agent.start("peer","p".repeat(22))).resolves.toBeUndefined();
 expect(Socket.prototype.setRecvBufferSize).toHaveBeenCalledWith(4*1024*1024);
 expect(diagnostic).toHaveBeenCalledWith("ice_buffer_short");expect(candidate).toHaveBeenCalled();
});


it("waits for the controlling HomeBase to nominate the live media path", () => {
  const agent = new IceAgent("bridge", "bridge-password", false, true);
  closers.push(() => agent.close());
  type Pair = { remote: { address: string; port: number }; relay: boolean };
  const state = agent as unknown as {
    onPeer: (packet: Buffer, pair: Pair) => void;
    sendVia: (pair: Pair, packet: Buffer) => void;
    check: (pair: Pair) => void;
    remote: { ufrag: string; pwd: string };
  };
  state.remote = { ufrag: "homebase", pwd: "homebase-password" };
  const send = vi.spyOn(state, "sendVia").mockImplementation(() => undefined);
  const diagnostics = vi.fn();
  const connected = vi.fn();
  agent.on("diagnostic", diagnostics).on("connected", connected);
  const direct = { remote: { address: "192.0.2.1", port: 5000 }, relay: false };
  const relay = { remote: { address: "192.0.2.2", port: 5001 }, relay: true };
  state.check(direct);
  const check = decodeStun(send.mock.calls[0]![1])!;
  state.onPeer(encodeStun(Stun.BINDING_OK, check.id, [], Buffer.from(state.remote.pwd), true), direct);
  expect(connected).not.toHaveBeenCalled();
  expect(agent.connected).toBe(false);

  const attributes: [number, Buffer][] = [
    [Attr.USERNAME, Buffer.from("bridge:homebase")],
    [Attr.CONTROLLING, Buffer.alloc(8, 1)],
    [Attr.USE_CANDIDATE, Buffer.alloc(0)],
  ];
  state.onPeer(encodeStun(Stun.BINDING, Buffer.alloc(12), attributes, Buffer.from("bad-password"), true), relay);
  expect(connected).not.toHaveBeenCalled();
  state.onPeer(encodeStun(Stun.BINDING, Buffer.alloc(12), attributes, Buffer.from("bridge-password"), true), relay);
  expect(connected).toHaveBeenCalledOnce();
  expect(diagnostics).toHaveBeenCalledWith("ice_selected_relay");
  agent.write(Buffer.from("live-command"));
  expect(send).toHaveBeenLastCalledWith(relay, Buffer.from("live-command"));
});
