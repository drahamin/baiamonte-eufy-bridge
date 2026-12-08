const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
let Panel;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../custom_components/eufy_security/www/evidence-panel.js"), "utf8"), {
  HTMLElement: class { attachShadow() {} },
  customElements: { define(_name, type) { Panel = type; } }, Date, Map, Set,
});

test("roster view is admin-only and escapes records, names and warnings", () => {
  const panel = new Panel();
  panel._hass = { user: { is_admin: false } };
  assert.equal(panel.homebaseTablesMarkup(), "");
  panel._hass.user.is_admin = true;
  panel._tables = { updated_at: new Date().toISOString(), warnings: ["<script>bad</script>"],
    stations: [{ name: "Pro", model: "T9000", roster_status: "loaded", roster_updated_at: new Date().toISOString(),
      people: [{ name: "<img onerror=bad>", recognized: true }] }], recordings: [] };
  const html = panel.homebaseTablesMarkup();
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;script/);
  assert.doesNotMatch(html, /<script>|<img onerror/);
  assert.match(html, /No unique HA person match/);
  assert.match(html, /empty response does not prove/);
});

test("inventory presence and unknown/invalid dates are never called current", () => {
  const panel = new Panel();
  const camera = { state: "idle", attributes: { connected: true, snapshot_available: true } };
  assert.equal(panel.snapshotStatus(camera).state, "stale");
  camera.attributes.snapshot_updated_at = "invalid";
  assert.equal(panel.snapshotStatus(camera).state, "stale");
  camera.attributes.snapshot_updated_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  assert.equal(panel.snapshotStatus(camera).state, "stale");
  camera.attributes.snapshot_updated_at = new Date().toISOString();
  assert.equal(panel.snapshotStatus(camera).state, "current");
  assert.match(panel.snapshotStatus(camera).label, /reachability unverified/);
  camera.attributes.bridge_available = false;
  assert.equal(panel.snapshotStatus(camera).state, "down");
});

test("non-admin cannot initiate a roster service call", async () => {
  const panel = new Panel();
  panel._hass = { user: { is_admin: false }, callWS() { throw new Error("must not call"); } };
  await panel.loadHomebaseTables();
});

for (const wrapped of [true, false]) {
  test(`bridge diagnostics match ${wrapped ? 'schema-21 wrapped' : 'legacy flat'} events`, async () => {
    const {EventEmitter} = require('node:events');
    const source = fs.readFileSync(path.join(__dirname,'../eufy-mega-ws/dashboard/server.cjs'),'utf8');
    const snippet = source.slice(source.indexOf('function bridgeSession('),source.indexOf('async function refreshAicSummary'));
    let socket;
    class FakeSocket extends EventEmitter {
      static OPEN=1; static CONNECTING=0;
      readyState=1;
      constructor() { super(); socket=this; queueMicrotask(()=>this.emit('open')); }
      send(raw) {
        const message=JSON.parse(raw);
        if(message.messageId==='state') queueMicrotask(()=>this.emit('message',Buffer.from(JSON.stringify({type:'result',messageId:'state',success:true,result:{state:{}}}))));
      }
      close() { this.readyState=3; }
      terminate() { this.close(); }
    }
    const ctx={WebSocket:FakeSocket,bridgeHost:'127.0.0.1',bridgePort:3000,bridgeSessionTimeoutMs:1000,bridgeEventTimeoutMs:500,setTimeout,clearTimeout};
    vm.runInNewContext(snippet+';globalThis.run=bridgeSession;',ctx);
    const result=ctx.run(21,(_state,_send,wait)=>wait(e=>e.source==='station'&&e.event==='database query aic events'));
    await new Promise(setImmediate);
    const event={source:'station',event:'database query aic events',data:{record_list:[{record_id:1}]}};
    socket.emit('message',Buffer.from(JSON.stringify(wrapped ? {type:'event',event} : {type:'event',...event})));
    assert.equal((await result).data.record_list[0].record_id,1);
    assert.equal(socket.readyState,3);
  });
}


test("S380 storage escapes station names and leaves unknown capacity unreported", () => {
  const panel = new Panel();
  panel._hass = { states: {
    one: { state: "50", attributes: { baiamonte_storage: true, baiamonte_device_key: "synthetic", homebase_name: "<b>Hub</b>", storage_metric: "used_percent", unit_of_measurement: "%" } },
    two: { state: "unknown", attributes: { baiamonte_storage: true, baiamonte_device_key: "synthetic", homebase_name: "<b>Hub</b>", storage_metric: "capacity", unit_of_measurement: "GiB" } }
  } };
  const html = panel.storageMarkup();
  assert.match(html, /50 %/);
  assert.match(html, /Not reported/);
  assert.match(html, /&lt;b&gt;Hub/);
  assert.doesNotMatch(html, /<b>Hub/);
  assert.doesNotMatch(html, /disk_path|serial_number/);
});
