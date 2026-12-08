import { isIP } from "node:net";
import { createHash } from "node:crypto";
export function nativeInputs(c, user) {
  const n = c.nativeRtc;
  if (
    !n ||
    !/^T9000[A-Za-z0-9]+$/.test(c.stationSn) ||
    !user ||
    typeof n.p2p_did !== "string" ||
    typeof n.p2p_license !== "string" ||
    !n.p2p_did ||
    !n.p2p_license
  )
    throw Error("Native route unavailable");
  const hosts = (
    Array.isArray(n.signaling_servers) ? n.signaling_servers : []
  ).map((s) => {
    try {
      const u = new URL(String(s).includes("://") ? s : `https://${s}`);
      return u.username || u.password ? "" : u.hostname;
    } catch {
      return "";
    }
  });
  const host = hosts.find((s) => isIP(s) === 4),
    domain = hosts.find((s) => /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(s));
  if (!host) throw Error("Native signalling host unavailable");
  return {
    sn: c.stationSn,
    did: n.p2p_did,
    lic: n.p2p_license,
    host,
    domain,
    userId: user,
    appId: createHash("sha256")
      .update(`baiamonte-native:${user}`)
      .digest("hex")
      .slice(0, 32),
  };
}
export function readOnlyQuery(cmd, body) {
  if (cmd !== 1350) return false;
  let p;
  try {
    p = JSON.parse(body.toString().replace(/\0+$/, ""));
  } catch {
    return false;
  }
  if (p.cmd === 1306)
    return (
      [10000, 10011, 10066].includes(p.payload?.cmd) &&
      [
        "person_basic_info",
        "history_record_info",
        "event_person_list",
      ].includes(p.payload?.table)
    );
  if (
    p.cmd !== 1308 ||
    !Array.isArray(p.payload) ||
    !p.payload.length ||
    p.payload.length > 8
  )
    return false;
  return p.payload.every(
    (x) =>
      typeof x?.file === "string" &&
      x.file.length > 0 &&
      x.file.length <= 1024 &&
      !/\.\.|[\\\0\n\r]|:\/\//.test(x.file),
  );
}

export function nativeCommandBody(cmd,body,channel){
 if(!readOnlyQuery(cmd,body))throw Error("Unsupported native query");
 return Buffer.from(JSON.stringify({...JSON.parse(body.toString().replace(/\0+$/,"")),mChannel:channel,mValue3:0}));
}
