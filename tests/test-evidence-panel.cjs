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


test("connector reports verified route, recovery and retained-roster warnings", () => {
 const panel=new Panel();
 const html=panel.connectorMarkup({connector:{transport:"web",fallback_used:true,read_ms:1234,roster_status:"not_returned"},last_attempt_status:"unavailable"});
 assert.match(html,/Web recovery connection/);assert.match(html,/automatic recovery used/);assert.match(html,/1.2 s/);assert.match(html,/latest read failed/);assert.match(html,/original read time/);
 assert.match(panel.connectorMarkup({connector:{transport:"<script>"}}),/Connection not reported/);
 assert.doesNotMatch(panel.connectorMarkup({connector:{transport:"native",fallback_used:true}}),/recovery used/);
});

test("recording controls offer best image and bounded crops without auto media", () => {
 const panel=new Panel();
 const html=panel.recordMediaMarkup({recognition_image_url:"/best",thumbnail_url:"/old",video_url:"/video",ai:{crops:[{image_url:"/crop",recognition:"<script>"}]}});
 assert.match(html,/data-image="\/best"/);assert.doesNotMatch(html,/data-image="\/old"/);
 assert.match(html,/AI crop/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<img|<video|autoplay/);
 assert.equal((panel.recordMediaMarkup({ai:{crops:Array(20).fill({image_url:"/crop"})}}).match(/AI crop/g)||[]).length,8);
});

test("protected media refuses external, encoded traversal and unexpected routes", async () => {
 const panel=new Panel();let fetched=0;
 panel._hass={fetchWithAuth(){fetched++;throw new Error("unexpected fetch");}};
 for(const route of ["https://example.org/private","//example.org/api","/api/baiamonte_eufy/evidence/../video","/api/baiamonte_eufy/evidence/%2e%2e/video","/api/baiamonte_eufy/evidence/opaque/video?token=private"]){
   assert.throws(()=>panel.protectedEvidencePath(route));
   await panel.loadProtectedImage({dataset:{image:route}});
   await panel.loadVideo({dataset:{video:route},closest(){return {};}});
 }
 assert.equal(fetched,0);
 assert.equal(panel.protectedEvidencePath("/api/baiamonte_eufy/evidence/opaque_12-3/ai/127"),"/api/baiamonte_eufy/evidence/opaque_12-3/ai/127");
});

test("storage refresh remains single-flight across HA renders", async () => {
 const panel=new Panel();let release,calls=0;
 panel.shadowRoot={querySelector(){return null;}};
 panel._hass={callWS(message){assert.equal(message.type,"call_service");assert.equal(message.service,"refresh_homebase_storage");assert.equal(message.return_response,true);calls++;return new Promise(r=>{release=r;});}};
 const button={disabled:false};const pending=panel.refreshStorage(button);
 await panel.refreshStorage({disabled:false});assert.equal(calls,1);assert.equal(panel._storageRefreshing,true);
 release();await pending;assert.equal(panel._storageRefreshing,false);assert.equal(button.disabled,false);
});


test("busy evidence reads retain the last success and show a retry status", () => {
 const panel=new Panel();
 const html=panel.connectorMarkup({connector:{transport:"native",read_ms:5000},last_attempt_status:"busy",last_read_at:"2026-01-01T00:00:00Z"});
 assert.match(html,/HomeBase is busy/);assert.match(html,/previous successful read is retained/);assert.match(html,/retry shortly/);
 assert.doesNotMatch(html,/latest read failed/);
});
