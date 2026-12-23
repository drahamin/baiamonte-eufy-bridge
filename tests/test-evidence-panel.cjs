const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
let Panel;
const createdUrls = [], revokedUrls = [];
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../custom_components/eufy_security/www/evidence-panel.js"), "utf8"), {
  HTMLElement: class { attachShadow() {} },
  customElements: { define(_name, type) { Panel = type; } }, Date, Map, Set,
  AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
  crypto: require("node:crypto").webcrypto,
  URL: {createObjectURL() { const url = `blob:fixture-${createdUrls.length}`; createdUrls.push(url); return url; },
    revokeObjectURL(url) { revokedUrls.push(url); }},
  window: {addEventListener() {}, removeEventListener() {}},
  document: {addEventListener() {}, removeEventListener() {}, createElement(tag) {
    return {tag, addEventListener(_type, handler) { this.onError = handler; }, replaceWith(...nodes) { this.parentElement.replaceChildren(...nodes); }, pause() { this.paused = true; }, removeAttribute(key) { delete this[key]; }, load() {}};
  }},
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

test("pages retain admin boundaries and release live previews on navigation", () => {
  const panel = new Panel();
  const containers = ["cameras", "events", "recordings", "homebase", "admin"].map(page => ({dataset:{page}}));
  panel.shadowRoot = {querySelectorAll(selector) { return selector === "[data-page]" ? containers : []; }};
  panel._hass = {user:{is_admin:false}};
  let stopped = 0;
  panel.stopAllLive = async () => { stopped++; };
  panel.selectPage("admin", false);
  assert.deepEqual(containers.filter(section => !section.hidden).map(section => section.dataset.page), ["cameras"]);
  panel.selectPage("recordings", false);
  assert.deepEqual(containers.filter(section => !section.hidden).map(section => section.dataset.page), ["recordings"]);
  assert.equal(stopped, 1);
  panel._hass.user.is_admin = true;
  panel.selectPage("admin", false);
  assert.deepEqual(containers.filter(section => !section.hidden).map(section => section.dataset.page), ["admin"]);
  assert.equal(stopped, 1);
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

test("recent activity does not change snapshot age or hide reported connection loss", () => {
  const panel = new Panel();
  const ago = minutes => new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const camera = {state: "idle", attributes: {
    snapshot_available: true,
    snapshot_updated_at: ago(1500),
    camera_last_activity_at: ago(1),
  }};
  assert.equal(panel.snapshotStatus(camera).state, "stale");
  assert.match(panel.snapshotStatus(camera).label, /recent camera activity/);
  camera.attributes.camera_reachability = "connection_reported_down";
  assert.match(panel.snapshotStatus(camera).label, /connection reported down/);
  camera.attributes.camera_reachability = "recent_activity";
  camera.attributes.camera_last_activity_at = ago(31);
  assert.match(panel.snapshotStatus(camera).label, /reachability unverified/);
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
 const crops = [{image_url:"/best"}, ...Array(20).fill({image_url:"/crop"}),
   ...Array.from({length:20}, (_,index)=>({image_url:`/crop-${index}`}))];
 const unique = panel.recordMediaMarkup({recognition_image_url:"/best",ai:{crops}});
 assert.equal((unique.match(/AI crop/g)||[]).length,8);
 assert.equal((unique.match(/data-image="\/crop"/g)||[]).length,1);
 assert.equal((unique.match(/data-image="\/best"/g)||[]).length,1);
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

const savedPath = "/api/baiamonte_eufy/evidence/front-fixture/video";
const savedResponse = {ok: true, async blob() { return {type: "video/mp4", size: 400}; }};
const buttonFor = (path = savedPath) => ({dataset: {video: path}, disabled: false,
  replaceWith(player) { this.replacedBy = player; }});

function savedVideoFixture() {
  const panel = new Panel();
  const calls = [];
  let rows = [];
  panel.shadowRoot = {querySelectorAll(selector) { assert.equal(selector, ".video-load"); return rows; }};
  panel._hass = {fetchWithAuth(path, {signal}) {
    return new Promise(resolve => calls.push({path, signal, resolve}));
  }};
  panel.stopAllLive = () => {};
  return {panel, calls, replaceRows(...buttons) {
    rows = buttons;
    for (const [path, state] of panel._savedVideos) panel.updateSavedVideoControls(path, state);
  }};
}

test("saved video survives detached rows, guards duplicate clicks, and restores the same player", async () => {
  const {panel, calls, replaceRows} = savedVideoFixture();
  const original = buttonFor();
  replaceRows(original);
  const pending = panel.loadVideo(original);
  assert.equal(original.disabled, true);
  assert.equal(calls[0].path, savedPath);
  replaceRows(); // The original button can disappear while the registry redraws.
  const replacement = buttonFor();
  const other = buttonFor("/api/baiamonte_eufy/evidence/other-fixture/video");
  replaceRows(replacement, other);
  assert.equal(replacement.disabled, true);
  assert.match(replacement.textContent, /Downloading/);
  assert.equal(other.disabled, false);
  await panel.loadVideo(replacement);
  assert.equal(calls.length, 1);
  calls[0].resolve(savedResponse);
  await pending;
  assert.equal(original.replacedBy, undefined);
  assert.equal(replacement.replacedBy.tag, "video");
  const next = buttonFor();
  replaceRows(next);
  assert.equal(next.replacedBy, replacement.replacedBy);
  assert.equal(calls.length, 1);
  const url = next.replacedBy.src;
  panel.disconnectedCallback();
  assert.equal(next.replacedBy.paused, true);
  assert.equal(next.replacedBy.src, undefined);
  assert.ok(revokedUrls.includes(url));
});

test("saved video keeps a redacted HTTP error across redraws and retries only on click", async () => {
  const {panel, calls, replaceRows} = savedVideoFixture();
  const original = buttonFor();
  replaceRows(original);
  const pending = panel.loadVideo(original);
  calls[0].resolve({ok: false, status: 503, text() { throw new Error("Do not read response data"); }});
  await pending;
  const next = buttonFor();
  replaceRows(next);
  assert.equal(next.disabled, false);
  assert.match(next.textContent, /HTTP 503.*Retry/);
  assert.equal(calls.length, 1);
  const retry = panel.loadVideo(next);
  calls[1].resolve({ok: true, async blob() { return {type: "text/html", size: 400}; }});
  await retry;
  assert.match(next.textContent, /did not return a saved MP4/);
  assert.equal(next.replacedBy, undefined);
});

test("leaving the panel aborts in-flight video and ignores a late response", async () => {
  const {panel, calls, replaceRows} = savedVideoFixture();
  const button = buttonFor();
  replaceRows(button);
  const pending = panel.loadVideo(button);
  const urlsBefore = createdUrls.length;
  panel.disconnectedCallback();
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(savedResponse);
  await pending;
  assert.equal(createdUrls.length, urlsBefore);
  assert.equal(panel._savedVideos.size, 0);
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

function liveFixture(camera, start = async () => {}) {
  const panel = new Panel();
  const entity = "camera.test";
  const calls = [];
  const still = {};
  const preview = {
    isConnected: true, childNodes: [still], querySelector() { return null; },
    replaceChildren(...children) {
      this.childNodes = children;
      for (const child of children) child.parentElement = this;
    },
  };
  const button = { closest: () => ({ querySelector: () => preview }) };
  panel.liveLimit = () => 4;
  panel._hass = {states: {[entity]: camera}, async callService(domain, service, _data, target) {
    calls.push([domain, service, target.entity_id]);
    if (service.startsWith("start_")) await start();
  }};
  return {panel, entity, calls, button, preview, still};
}

test("the GUI selects configured native RTSP and stops the same transport", async () => {
  const {panel, entity, calls, button, preview, still} = liveFixture({
    state: "idle", attributes: {access_token: "fixture", native_rtsp_live_ready: true},
  });
  await panel.startLive(entity, button);
  assert.match(button.textContent, /Connecting/);
  const image = preview.childNodes[0];
  assert.match(image.src, /live_only=1/);
  await panel.stopLive(entity);
  assert.deepEqual(calls.map(call => call[1]), ["start_rtsp_livestream", "stop_rtsp_livestream"]);
  assert.equal(preview.childNodes[0], still);
});

test("closing the GUI during a pending P2P start releases it without opening the player", async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const {panel, entity, calls, button, preview, still} = liveFixture({
    state: "idle", attributes: {access_token: "fixture"},
  }, () => pending);
  const opening = panel.startLive(entity, button);
  await panel.stopAllLive();
  finish();
  await opening;
  assert.deepEqual(calls.map(call => call[1]), ["start_p2p_livestream", "stop_p2p_livestream"]);
  assert.equal(preview.childNodes[0], still);
  assert.equal(panel._liveCameras.size, 0);
});

test("an existing camera stream can be viewed without starting or stopping it", async () => {
  const {panel, entity, calls, button} = liveFixture({
    state: "streaming", attributes: {access_token: "fixture"},
  });
  await panel.startLive(entity, button);
  await panel.stopLive(entity);
  assert.equal(calls.length, 0);
});

test("a broken live proxy restores the saved picture and stops its owned session", async () => {
  const {panel, entity, calls, button, preview, still} = liveFixture({
    state: "idle", attributes: {access_token: "fixture", native_rtsp_live_ready: false},
  });
  await panel.startLive(entity, button);
  preview.childNodes[0].onError();
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(call => call[1]), ["start_p2p_livestream", "stop_p2p_livestream"]);
  assert.equal(preview.childNodes[0], still);
  assert.match(button.textContent, /No live video/);
});


for (const model of ["T8173", "T817L"]) {
  test(`paired ${model} admin preview uses the same attempt for start, image and stop`, async () => {
    const {panel, entity, button, preview} = liveFixture({
      state: "idle", attributes: {access_token: "fixture", model, station_model: "T9000"},
    });
    const calls = [];
    panel._hass.user = {is_admin: true};
    panel._hass.callService = async (_domain, service, data, target) => {
      calls.push({service, attempt: data.attempt_id, entity: target.entity_id});
    };
    await panel.startLive(entity, button);
    const attempt = calls[0].attempt;
    assert.match(attempt, /^[a-f0-9]{32}$/);
    assert.match(preview.childNodes[0].src, new RegExp(`live_only=1.*&attempt_id=${attempt}$`));
    await panel.stopLive(entity);
    assert.deepEqual(calls, [
      {service: "start_owned_preview", attempt, entity},
      {service: "stop_owned_preview", attempt, entity},
    ]);
  });
}

test("Guest recordings in the admin panel read only the saved archive and reject foreign URLs", async () => {
  const panel = new Panel();
  const requests = [];
  const url = `/api/baiamonte_eufy/guest_recordings/${"a".repeat(64)}`;
  const foreign = `https://elsewhere.example/guest_recordings/${"b".repeat(64)}`;
  panel.renderGuestRecordings = () => {};
  panel.updateSavedVideoControls = () => {};
  panel._hass = {
    user: {is_admin: false},
    async fetchWithAuth(path) {
      requests.push(path);
      if (path === "/api/baiamonte_eufy/guest_recordings") return {
        ok: true,
        json: async () => ({recordings: [
          {url, event_time: "2026-12-12T10:00:00Z"},
          {url: foreign, event_time: "2026-12-12T10:00:00Z"},
        ]}),
      };
      return {ok: true, blob: async () => ({type: "video/mp4", size: 42})};
    },
  };
  await panel.loadGuestRecordings();
  await panel.loadVideo({dataset: {video: url}});
  assert.deepEqual(requests, []);
  panel._hass.user.is_admin = true;
  await panel.loadGuestRecordings();
  assert.equal(panel._guestRecordings.length, 1);
  assert.match(panel.guestRecordingsMarkup(), /Play saved clip/);
  assert.doesNotMatch(panel.guestRecordingsMarkup(), /elsewhere/);
  await panel.loadVideo({dataset: {video: foreign}});
  await panel.loadVideo({dataset: {video: url}});
  assert.deepEqual(requests, ["/api/baiamonte_eufy/guest_recordings", url]);
  assert.equal(panel._savedVideos.get(url).status, "ready");
});
