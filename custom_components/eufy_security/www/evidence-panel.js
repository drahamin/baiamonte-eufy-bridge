const adminPages = [
  ["cameras", "Cameras"], ["events", "Events"], ["recordings", "Recordings"],
  ["homebase", "HomeBase"], ["admin", "Admin"],
];
const bridgeAppPath = "/app/3368b1e5_baiamonte_eufy_bridge";

const guestClipPath = /^\/api\/baiamonte_eufy\/guest_recordings\/[a-f0-9]{64}$/;

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

class BaiamonteEufySecurityPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._events = [];
    this._loading = false;
    this._error = "";
    this._rendered = false;
    this._objectUrls = [];
    this._savedVideos = new Map();
    this._liveCameras = new Map();
    this._visibilityHandler = () => {
      if (document.hidden) void this.stopAllLive();
    };
    this._snapshotBusy = false;
    this._days = 1;
    this._source = "hybrid";
    this._snapshotIndexPromise = null;
    this._snapshotPreviews = new Map();
    this._snapshotQueue = new Set();
    this._page = "cameras";
    this._pageFromLocation = () => {
      const section = new URLSearchParams(location.search).get("section");
      this.selectPage(section, false);
    };
  }

  set hass(value) {
    this._hass = value;
    if (!this._rendered) {
      this._pageFromLocation();
      this.render();
    } else if (this._page === "homebase") {
      this.updateStorageView();
    } else if (this._page === "cameras") {
      this.updateCameraSnapshots();
    }
    if (!this._cameraRegistryLoading && !this._cameraIds) this.loadCameraRegistry();
  }

  updateCameraSnapshots() {
    let imagesChanged = false;
    for (const card of this.shadowRoot.querySelectorAll(".camera")) {
      const camera = this._hass.states[card.dataset.entity];
      if (!camera) continue;
      const stamp = camera.attributes?.snapshot_updated_at || "";
      const available = String(camera.attributes?.snapshot_available === true);
      if (stamp !== card.dataset.stamp || available !== card.dataset.available) {
        card.dataset.stamp = stamp;
        card.dataset.available = available;
        imagesChanged = true;
      }
      const badge = card.querySelector(".snapshot-status");
      const status = this.snapshotStatus(camera);
      if (badge && badge.getAttribute("aria-label") !== status.label) {
        badge.className = `snapshot-status ${status.state}`;
        badge.title = status.label;
        badge.setAttribute("aria-label", status.label);
      }
    }
    if (imagesChanged) this.observeCameraSnapshots();
  }

  updateStorageView() {
    const storage = this.shadowRoot.querySelector("#storage-view");
    if (!storage) return;
    const markup = this.storageMarkup();
    if (this._lastStorageMarkup === markup) return;
    this._lastStorageMarkup = markup;
    storage.innerHTML = markup;
    storage.querySelector("#refresh-storage")?.addEventListener("click", event => this.refreshStorage(event.currentTarget));
  }

  set panel(value) { this._panel = value; }

  connectedCallback() {
    document.addEventListener("visibilitychange", this._visibilityHandler);
    window.addEventListener("popstate", this._pageFromLocation);
    this._pageFromLocation();
    if (this._hass && !this._rendered) this.render();
  }

  disconnectedCallback() {
    document.removeEventListener("visibilitychange", this._visibilityHandler);
    window.removeEventListener("popstate", this._pageFromLocation);
    this._snapshotObserver?.disconnect();
    this._snapshotQueue.clear();
    this.clearSnapshotPreviews();
    this._guestRecordingsLoading?.abort();
    this._guestRecordingsLoading = null;
    void this.stopAllLive();
    for (const state of this._savedVideos.values()) {
      state.controller?.abort();
      for (const player of state.players || []) {
        player.pause();
        player.removeAttribute("src");
        player.load();
      }
      if (state.url) URL.revokeObjectURL(state.url);
    }
    this._savedVideos.clear();
    this._rendered = false;
    this._objectUrls.forEach((url) => URL.revokeObjectURL(url));
    this._objectUrls = [];
  }

  storageMarkup() {
    const states = Object.values(this._hass?.states || {}).filter(state => state.attributes?.baiamonte_storage);
    if (!states.length) return "";
    const groups = new Map();
    for (const state of states) {
      const a = state.attributes, key = a.baiamonte_device_key;
      if (!groups.has(key)) groups.set(key, { name: a.homebase_name, values: {} });
      const raw = state.state;
      groups.get(key).values[a.storage_metric] = raw !== "unknown" && raw !== "unavailable" && Number.isFinite(Number(raw)) ? `${esc(raw)} ${esc(a.unit_of_measurement || "")}` : "Not reported";
    }
    return `<section class="section"><h2>S380 storage</h2><p class="sub">Read-only drive information. Unreported values remain unknown.</p><button id="refresh-storage" class="load" ${this._storageRefreshing ? "disabled" : ""}>${this._storageRefreshing ? "Reading storage…" : "Refresh storage"}</button><span id="storage-message" role="status"></span><div class="table-scroll"><table><thead><tr><th>HomeBase</th><th>Drive</th><th>Recording area</th><th>Used</th><th>Free</th><th>Usage</th></tr></thead><tbody>${[...groups.values()].map(group => `<tr><td>${esc(group.name)}</td>${["capacity", "recording_capacity", "used", "free", "used_percent"].map(key => `<td>${group.values[key] || "Not reported"}</td>`).join("")}</tr>`).join("")}</tbody></table></div></section>`;
  }

  async refreshStorage(button) {
    if (this._storageRefreshing) return;
    this._storageRefreshing = true;
    button.disabled = true;
    const status = this.shadowRoot.querySelector("#storage-message");
    try {
      await this._hass.callWS({ type: "call_service", domain: "eufy_security", service: "refresh_homebase_storage", service_data: {}, return_response: true });
      if (status) status.textContent = " Report requested; values update when the HomeBase replies.";
    } catch { if (status) status.textContent = " Storage request failed; retry when the HomeBase is reachable."; }
    finally {
      this._storageRefreshing = false;
      button.disabled = false;
      const current = this.shadowRoot.querySelector("#refresh-storage");
      if (current) { current.disabled = false; current.textContent = "Refresh storage"; }
    }
  }

  liveLimit() {
    // Match the official phone app's single live view while preserving the E10
    // display's four-tile video wall on tablet/desktop-sized screens.
    return window.matchMedia("(max-width: 900px)").matches ? 1 : 4;
  }

  async stopLive(entityId, button = null, preview = null, failed = false) {
    const session = this._liveCameras.get(entityId);
    if (!session || session.stopping) return;
    session.cancelled = true;
    clearInterval(session.firstFrameCheck);
    clearTimeout(session.timer);
    session.image?.removeAttribute("src");
    if (!session.started) return; // The pending start will run cleanup when it settles.
    session.stopping = true;
    button ||= session.button;
    preview ||= session.preview;
    button.disabled = true;
    button.textContent = "Stopping…";
    try {
      if (session.owned) {
        const service = session.attempt ? "stop_owned_preview" : `stop_${session.transport}_livestream`;
        const data = session.attempt ? { attempt_id: session.attempt } : {};
        await session.hass.callService("eufy_security", service, data, { entity_id: entityId });
      }
    } catch {
      // The bridge may already have stopped an expired session.
    } finally {
      this._liveCameras.delete(entityId);
      if (session.image?.parentElement === preview) {
        session.image.replaceWith(...session.saved);
      }
      button.textContent = failed ? "No live video — retry" : "Live";
      button.disabled = false;
    }
  }

  async stopAllLive() {
    await Promise.allSettled([...this._liveCameras.keys()].map((id) => this.stopLive(id)));
  }

  async loadEvents() {
    if (!this._hass || this._loading || this._tablesLoading) return;
    const days = Number(this.shadowRoot.querySelector("#days")?.value || this._days);
    const source = this.shadowRoot.querySelector("#source")?.value || this._source;
    this._days = days;
    this._source = source;
    await this.stopAllLive();
    this._loading = true;
    this._error = "";
    this.render();
    try {
      const response = await this._hass.callWS({
        type: "call_service",
        domain: "eufy_security",
        service: "search_events",
        service_data: { days, source, max_results: 100 },
        return_response: true,
      });
      const result = response?.response ?? response;
      this._events = result?.events ?? [];
      this._summary = result;
    } catch (error) {
      this._error = error?.message || "The HomeBase evidence query failed";
    } finally {
      this._loading = false;
      this.render();
    }
  }

  async loadHomebaseTables() {
    if (!this._hass?.user?.is_admin || this._tablesLoading || this._loading) return;
    this._days = Number(this.shadowRoot.querySelector("#recording-days")?.value || this._days);
    await this.stopAllLive();
    this._tablesLoading = true;
    this._tablesError = "";
    this.render();
    try {
      const response = await this._hass.callWS({
        type: "call_service", domain: "eufy_security", service: "homebase_tables",
        service_data: { days: this._days }, return_response: true,
      });
      this._tables = response?.response ?? response;
    } catch (error) {
      this._tablesError = error?.message || "HomeBase tables unavailable; retry shortly";
    } finally {
      this._tablesLoading = false;
      this.render();
    }
  }

  connectorMarkup(station) {
    const connector = station.connector || {};
    const route = connector.transport === "native" ? "Native connection" : connector.transport === "web" ? "Web recovery connection" : "Connection not reported";
    const recovery = connector.transport === "web" && connector.fallback_used === true ? " · automatic recovery used" : "";
    const duration = Number.isFinite(connector.read_ms) && connector.read_ms >= 0 && connector.read_ms <= 60000 ? ` · ${(connector.read_ms / 1000).toFixed(1)} s` : "";
    const lastRead = Date.parse(station.last_read_at || station.roster_updated_at || "");
    const when = Number.isFinite(lastRead) ? ` · last successful read ${esc(new Date(lastRead).toLocaleString())}` : "";
    const warning = station.last_attempt_status === "unavailable" ? '<p class="error" role="status">The latest read failed. Previously loaded people and the last successful read are retained.</p>' : "";
    const busy = station.last_attempt_status === "busy" ? '<p class="sub" role="status">HomeBase is busy with another operation. The previous successful read is retained; retry shortly.</p>' : "";
    const roster = connector.roster_status === "not_returned" ? '<p class="sub">The latest read did not return a face roster. Any retained roster keeps its original read time.</p>' : "";
    return `<p class="sub connector-read">${route}${recovery}${duration}${when}</p>${warning}${busy}${roster}`;
  }

  recordMediaMarkup(record) {
    const best = record.recognition_image_url || record.thumbnail_url;
    const ai = record.ai || {};
    const crops = [...(Array.isArray(ai.faces) ? ai.faces : []), ...(Array.isArray(ai.crops) ? ai.crops : [])]
      .filter((item, index, items) => item?.image_url && item.image_url !== best &&
        items.findIndex(other => other?.image_url === item.image_url) === index).slice(0, 8)
      .map(item => `<figure><button class="protected-image-load" data-image="${esc(item.image_url)}">AI crop</button><figcaption>${esc(item.recognition || (item.recognized ? "Recognized person" : "Unidentified person"))}</figcaption></figure>`).join("");
    return `<div class="record-media-actions">${best ? `<button class="protected-image-load" data-image="${esc(best)}">Best image</button>` : "No stored image"}${record.video_url ? `<button class="video-load" data-video="${esc(record.video_url)}">Saved video</button>` : " · video unavailable"}</div>${crops ? `<div class="ai-images">${crops}</div>` : ""}`;
  }

  homebaseTablesMarkup() {
    if (!this._hass?.user?.is_admin) return "";
    const data = this._tables;
    const people = (data?.stations || []).map((station) => {
      const rows = (station.people || []).map((person) => {
        const link = person.ha_persons?.[0];
        return `<tr><td data-label="Name">${esc(person.name)}</td><td data-label="Profile">${person.recognized ? "Named profile" : "Unknown profile"}</td><td data-label="HA person">${link ? `<button class="linked-person" data-person="${esc(link.entity_id)}">${esc(link.entity_id)}${link.user_linked ? " · user linked" : ""}</button>` : "No unique HA person match"}</td></tr>`;
      }).join("");
      return `<h3>${esc(station.name)} · ${esc(station.model)}</h3>${this.connectorMarkup(station)}<p class="sub">${station.roster_status === "loaded" ? `Roster last read ${esc(new Date(station.roster_updated_at).toLocaleString())}` : "This HomeBase has not returned a face roster."}</p>${rows ? `<div class="table-scroll"><table><thead><tr><th>Name</th><th>Profile</th><th>Home Assistant person</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="sub">No roster entries returned.</p>'}`;
    }).join("");
    const recordings = (data?.recordings || []).map((record) => `<tr data-recording-row><td data-label="Recorded">${esc(record.start ? new Date(record.start).toLocaleString() : "Time unknown")}</td><td data-label="Camera">${esc(record.device_name)}</td><td data-label="HomeBase">${esc(record.station_name)}</td><td data-label="Detection">${esc((record.ai?.categories || record.ai_categories || []).join(", ") || "Not classified")}</td><td data-label="People">${esc((record.ai?.recognized_people || record.recognized_people || []).join(", ") || "—")}</td><td data-label="Media" class="media">${this.recordMediaMarkup(record)}</td></tr>`).join("");
    return `<section class="section homebase-tables"><h3>HomeBase recordings & people</h3><p class="sub">Refresh stored recordings, named sightings and the face roster for the selected window. Up to 200 recording results.</p><button id="load-tables" class="load" ${this._tablesLoading || this._loading ? "disabled" : ""}>${this._tablesLoading ? "Reading HomeBase…" : "Refresh recordings & people"}</button>${this._tablesError ? `<p class="error" role="alert">${esc(this._tablesError)}</p>` : ""}${data ? `<p class="sub">Last read ${esc(new Date(data.updated_at).toLocaleString())}. ${(data.warnings || []).map(esc).join(" · ")}</p><details open><summary>Face roster</summary>${people || '<p>No compatible HomeBase is ready.</p>'}</details><details open><summary>Recording table · ${(data.recordings || []).length} results</summary><label class="field">Filter camera, person or detection<input id="record-filter" type="search" placeholder="Search loaded recordings"></label><div class="table-scroll"><table><thead><tr><th>Recorded</th><th>Camera</th><th>HomeBase</th><th>Detection</th><th>People</th><th>Stored media</th></tr></thead><tbody>${recordings || '<tr><td colspan="6">No recordings returned for this window. Check warnings above; an empty response does not prove there were no events.</td></tr>'}</tbody></table></div></details>` : ""}</section>`;
  }

  async refreshSnapshots(button) {
    if (!this._hass || this._snapshotIndexPromise) return;
    button.disabled = true;
    button.textContent = "Refreshing…";
    this._snapshotIndexPromise = this._hass.callWS({
      type: "call_service",
      domain: "eufy_security",
      service: "refresh_snapshots",
      service_data: {},
      return_response: true,
    });
    try {
      const response = await this._snapshotIndexPromise;
      const result = response?.response ?? response;
      button.textContent = `${result?.updated || 0} refreshed`;
      await new Promise((resolve) => setTimeout(resolve, 800));
      this.clearSnapshotPreviews();
      this.render();
    } catch (_error) {
      button.textContent = "Refresh failed — retry";
      button.disabled = false;
    } finally {
      this._snapshotIndexPromise = null;
    }
  }

  async loadCameraRegistry() {
    this._cameraRegistryLoading = true;
    try {
      const entities = await this._hass.callWS({ type: "config/entity_registry/list" });
      this._cameraIds = new Set(entities
        .filter((entity) => entity.platform === "eufy_security" && entity.entity_id.startsWith("camera."))
        .map((entity) => entity.entity_id));
    } catch (_error) {
      this._cameraIds = new Set();
    } finally {
      this._cameraRegistryLoading = false;
      this.render();
    }
  }

  cameraEntities() {
    if (!this._hass) return [];
    return Object.values(this._hass.states)
      .filter((state) => state.entity_id.startsWith("camera."))
      .filter((state) => {
        if (this._cameraIds?.size) return this._cameraIds.has(state.entity_id);
        const text = `${state.entity_id} ${state.attributes?.friendly_name || ""}`.toLowerCase();
        return text.includes("eufy") || text.includes("homebase") || text.includes("dock");
      })
      .sort((a, b) => (a.attributes?.friendly_name || a.entity_id).localeCompare(b.attributes?.friendly_name || b.entity_id));
  }

  snapshotStatus(camera) {
    const connected = camera.state !== "unavailable" && camera.attributes?.bridge_available !== false;
    const available = Boolean(camera.attributes?.snapshot_available);
    const updatedAt = camera.attributes?.snapshot_updated_at;
    if (!connected) return { state: "down", label: "Bridge or camera entity unavailable" };
    const observed = Date.parse(camera.attributes?.camera_last_activity_at);
    const activityAge = Date.now() - observed;
    const reachability = camera.attributes?.camera_reachability;
    const activity = reachability === "active_stream" ? "Live stream active"
      : reachability === "connection_reported_down" ? "Connection reported down"
      : activityAge >= 0 && activityAge <= 30 * 60 * 1000 ? "Recent camera activity"
      : "Reachability unverified";
    if (!available) return { state: "pending", label: `Checking latest snapshot · ${activity}` };
    if (!updatedAt) return { state: "stale", label: `Stored image · capture time unknown · ${activity}` };
    const timestamp = new Date(updatedAt).getTime();
    if (timestamp > Date.now() + 5 * 60 * 1000) return { state: "stale", label: "Stored image · timestamp is ahead of the clock" };
    const ageMs = Math.max(0, Date.now() - timestamp);
    const minutes = Math.floor(ageMs / 60000);
    const age = minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
    if (!Number.isFinite(ageMs)) return { state: "stale", label: "Stored image · invalid timestamp" };
    const basis = camera.attributes?.snapshot_time_basis === "received" ? "Image received" : "Snapshot";
    return ageMs <= 24 * 60 * 60 * 1000
      ? { state: "current", label: `${basis} ${age} · ${activity}` }
      : { state: "stale", label: `${basis} stale (${age}) · ${activity}` };
  }

  moreInfo(entityId) {
    this.dispatchEvent(new CustomEvent("hass-more-info", {
      bubbles: true, composed: true, detail: { entityId },
    }));
  }

  protectedEvidencePath(value) {
    if (typeof value !== "string" || !/^\/api\/baiamonte_eufy\/evidence\/[A-Za-z0-9_-]{1,128}\/(?:thumbnail|recognition-image|video|ai\/[0-9]{1,3})$/.test(value)) {
      throw new Error("Invalid stored media route");
    }
    return value;
  }

  guestRecordingsMarkup() {
    const rows = (this._guestRecordings || []).map(({ url, event_time }) => {
      const when = new Date(event_time).toLocaleString();
      return `<li><time>${esc(when)}</time> <button class="video-load" data-video="${esc(url)}">Play saved clip</button></li>`;
    }).join("");
    return `<h3>Guest recordings</h3>
      <button class="load" id="load-guest-recordings" ${this._guestRecordingsLoading ? "disabled" : ""}>Refresh saved clips</button>
      <p class="sub" role="status">${esc(this._guestRecordingMessage || "")}</p>
      ${rows ? `<ul>${rows}</ul>` : ""}`;
  }

  renderGuestRecordings() {
    const section = this.shadowRoot.querySelector("#guest-recordings");
    if (!section) return;
    section.innerHTML = this.guestRecordingsMarkup();
    section.querySelector("#load-guest-recordings").addEventListener("click", () => this.loadGuestRecordings());
    section.querySelectorAll(".video-load").forEach(button => button.addEventListener("click", () => this.loadVideo(button)));
    for (const [path, state] of this._savedVideos) {
      if (guestClipPath.test(path)) this.updateSavedVideoControls(path, state);
    }
  }

  async loadGuestRecordings() {
    if (!this._hass.user?.is_admin || this._guestRecordingsLoading) return;
    const controller = new AbortController();
    this._guestRecordingsLoading = controller;
    this._guestRecordingMessage = "Reading saved clips…";
    this.renderGuestRecordings();
    try {
      const response = await this._hass.fetchWithAuth("/api/baiamonte_eufy/guest_recordings", { signal: controller.signal });
      if (!response.ok) throw new Error("Unable to list saved Guest recordings");
      const { recordings } = await response.json();
      if (!Array.isArray(recordings) || recordings.length > 8) throw new Error("Invalid saved Guest recordings");
      if (controller.signal.aborted) return;
      this._guestRecordings = recordings.filter(record => record && typeof record.url === "string" &&
        guestClipPath.test(record.url) && typeof record.event_time === "string" && Number.isFinite(Date.parse(record.event_time)));
      const retained = new Set(this._guestRecordings.map(record => record.url));
      for (const [path, state] of this._savedVideos) {
        if (!guestClipPath.test(path) || retained.has(path)) continue;
        state.controller?.abort();
        if (state.url) URL.revokeObjectURL(state.url);
        this._savedVideos.delete(path);
      }
      this._guestRecordingMessage = this._guestRecordings.length ? "" : "No Guest clips have been saved yet.";
    } catch {
      if (!controller.signal.aborted) this._guestRecordingMessage = "Could not read saved Guest recordings.";
    } finally {
      if (this._guestRecordingsLoading === controller) {
        this._guestRecordingsLoading = null;
        this.renderGuestRecordings();
      }
    }
  }

  async loadProtectedImage(button) {
    button.disabled = true;
    button.textContent = "Loading…";
    try {
      const response = await this._hass.fetchWithAuth(this.protectedEvidencePath(button.dataset.image));
      if (!response.ok) throw new Error(`Image request returned ${response.status}`);
      if (!button.isConnected) return;
      const blob = await response.blob();
      if (!button.isConnected) return;
      const url = URL.createObjectURL(blob);
      this._objectUrls.push(url);
      const image = document.createElement("img");
      image.alt = "Eufy evidence image";
      image.src = url;
      const figure = button.closest("figure");
      if (figure) figure.prepend(image);
      else button.closest(".media")?.prepend(image);
      button.remove();
    } catch (_error) {
      button.disabled = false;
      button.textContent = "Retry image";
    }
  }

  updateSavedVideoControls(path, state) {
    const buttons = [...this.shadowRoot.querySelectorAll(".video-load")]
      .filter(button => button.dataset.video === path);
    buttons.forEach((button, index) => {
      button.disabled = state.status === "loading";
      if (state.status === "loading") {
        button.textContent = guestClipPath.test(path) ? "Loading archived clip…" : "Downloading from HomeBase…";
      } else if (state.status === "error") {
        button.textContent = state.message;
      } else if (state.status === "ready") {
        let player = state.players[index];
        if (!player) {
          player = document.createElement("video");
          player.controls = true;
          player.autoplay = index === 0;
          player.src = state.url;
          state.players[index] = player;
        }
        if (guestClipPath.test(path)) {
          const download = document.createElement("a");
          download.href = state.url;
          download.download = "eufy-guest-recording.mp4";
          download.textContent = "Download MP4";
          button.replaceWith(player, download);
        } else {
          button.replaceWith(player);
        }
      }
    });
  }

  async loadVideo(button) {
    let path;
    try {
      const route = button.dataset.video;
      if (typeof route === "string" && guestClipPath.test(route)) {
        if (!this._hass.user?.is_admin) throw new Error();
        path = route;
      } else {
        path = this.protectedEvidencePath(route);
        if (!path.endsWith("/video")) throw new Error();
      }
    } catch {
      button.textContent = "Invalid stored video route";
      return;
    }
    const existing = this._savedVideos.get(path);
    if (existing?.status === "loading" || existing?.status === "ready") return;
    const controller = new AbortController();
    const state = {status: "loading", controller};
    this._savedVideos.set(path, state);
    this.updateSavedVideoControls(path, state);
    try {
      const response = await this._hass.fetchWithAuth(path, {signal: controller.signal});
      if (!response.ok) throw new Error(`Saved video unavailable (HTTP ${response.status}) · Retry`);
      const blob = await response.blob();
      if (this._savedVideos.get(path) !== state) return;
      if (!blob.size || blob.type.split(";", 1)[0] !== "video/mp4") {
        throw new Error("HomeBase did not return a saved MP4 · Retry");
      }
      state.url = URL.createObjectURL(blob);
      state.players = [];
      state.status = "ready";
    } catch (error) {
      if (this._savedVideos.get(path) !== state) return;
      state.status = "error";
      state.message = /^(Saved video unavailable \(HTTP \d{3}\)|HomeBase did not return a saved MP4) · Retry$/.test(error?.message)
        ? error.message : "Saved video unavailable · Retry";
    }
    this.updateSavedVideoControls(path, state);
  }

  async startLive(entityId, button) {
    const preview = button.closest(".camera")?.querySelector(".camera-preview");
    if (!preview) return;
    if (this._liveCameras.has(entityId)) {
      await this.stopLive(entityId, button, preview);
      return;
    }
    const limit = this.liveLimit();
    if (limit === 1 && this._liveCameras.size) await this.stopAllLive();
    if (this._liveCameras.has(entityId) || this._liveCameras.size >= limit) {
      button.textContent = `${limit} live feed${limit === 1 ? "" : "s"} maximum`;
      return;
    }
    if (this._snapshotBusy) {
      button.textContent = "Waiting for snapshot";
      setTimeout(() => {
        if (!this._liveCameras.has(entityId)) button.textContent = "Live";
      }, 2000);
      return;
    }
    const hass = this._hass;
    const camera = hass.states[entityId];
    const token = camera?.attributes?.access_token;
    if (!token) {
      button.textContent = "Live token unavailable";
      return;
    }
    const session = {
      hass, button, preview,
      owned: camera.state !== "streaming",
      transport: camera.attributes.native_rtsp_live_ready === true ? "rtsp" : "p2p",
    };
    if (session.owned && hass.user?.is_admin && camera.attributes.station_model === "T9000" &&
        ["T8173", "T817L"].includes(camera.attributes.model)) {
      session.attempt = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    this._liveCameras.set(entityId, session);
    button.disabled = true;
    button.textContent = "Starting…";
    try {
      if (session.owned) {
        const service = session.attempt ? "start_owned_preview" : `start_${session.transport}_livestream`;
        const data = session.attempt ? { attempt_id: session.attempt } : {};
        await hass.callService("eufy_security", service, data, { entity_id: entityId });
      }
      session.started = true;
      if (session.cancelled || !preview.isConnected || document.hidden) {
        await this.stopLive(entityId);
        return;
      }

      const image = document.createElement("img");
      image.alt = camera.attributes.friendly_name || entityId;
      session.image = image;
      const status = preview.querySelector(".snapshot-status");
      session.saved = [...preview.childNodes].filter((node) => node !== status);
      const fail = () => {
        if (this._liveCameras.get(entityId) === session) void this.stopLive(entityId, button, preview, true);
      };
      const confirmFrame = () => {
        if (session.cancelled || !image.naturalWidth) return;
        clearInterval(session.firstFrameCheck);
        clearTimeout(session.timer);
        button.textContent = "Stop";
        session.timer = setTimeout(() => void this.stopLive(entityId), 5 * 60 * 1000);
      };
      image.addEventListener("error", fail, {once: true});
      session.firstFrameCheck = setInterval(confirmFrame, 250);
      session.timer = setTimeout(fail, session.attempt ? 18000 : 15000);
      button.textContent = "Connecting — click to stop";
      preview.replaceChildren(...[status, image].filter(Boolean));
      const attempt = session.attempt ? `&attempt_id=${session.attempt}` : "";
      image.src = `/api/camera_proxy_stream/${encodeURIComponent(entityId)}?live_only=1&token=${encodeURIComponent(token)}${attempt}`;
    } catch (error) {
      if (session.started) {
        await this.stopLive(entityId, button, preview, true);
        return;
      }
      this._liveCameras.delete(entityId);
      button.textContent = "Live failed — retry";
      if (!session.cancelled && preview.isConnected) {
        button.title = error?.message || "Camera did not deliver media";
      }
    } finally {
      button.disabled = false;
    }
  }

  async loadCameraSnapshot(card, button) {
    const entityId = card.dataset.entity;
    if (button.disabled || this._snapshotBusy || this._liveCameras.has(entityId)) return;
    const token = this._hass.states[entityId]?.attributes?.access_token;
    if (!token) {
      button.textContent = "Unavailable";
      return;
    }
    const stamp = card.dataset.stamp;
    this._snapshotBusy = true;
    button.disabled = true;
    button.textContent = "Loading…";
    try {
      const cachedPath = `/api/camera_proxy/${encodeURIComponent(entityId)}?token=${encodeURIComponent(token)}`;
      const response = await this.fetchSnapshot(cachedPath);
      if (!response.ok) throw new Error(`Snapshot returned ${response.status}`);
      const blob = await response.blob();
      if (blob.size < 100) throw new Error("Snapshot was empty");
      if (!card.isConnected || card.dataset.stamp !== stamp || this._liveCameras.has(entityId)) {
        button.textContent = "Latest snapshot";
        return;
      }
      const url = URL.createObjectURL(blob);
      const previous = this._snapshotPreviews.get(entityId);
      if (previous) URL.revokeObjectURL(previous.url);
      this._snapshotPreviews.set(entityId, {url, stamp});
      this.placeSnapshot(card, url);
      const status = card.querySelector(".snapshot-status");
      if (status?.classList.contains("pending")) {
        status.className = "snapshot-status stale";
        status.title = "Stored image loaded · capture time unknown";
      } else {
        status?.classList.remove("down");
      }
      button.textContent = "Refresh";
    } catch (_error) {
      const status = card.querySelector(".snapshot-status");
      if (status) {
        status.className = "snapshot-status down";
        status.title = "Snapshot unavailable";
      }
      button.textContent = "Retry snapshot";
    } finally {
      button.disabled = false;
      this._snapshotBusy = false;
      this.loadNextVisibleSnapshot();
    }
  }

  async fetchSnapshot(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      return await this._hass.fetchWithAuth(path, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  availablePages() {
    return this._hass?.user?.is_admin ? adminPages : adminPages.slice(0, 3);
  }

  selectPage(section, writeHistory = true) {
    const next = this.availablePages().some(([page]) => page === section) ? section : "cameras";
    if (next !== "cameras" && this._page === "cameras") void this.stopAllLive();
    if (next !== this._page) {
      for (const video of this.shadowRoot.querySelectorAll("video")) video.pause();
    }
    this._page = next;
    if (writeHistory) {
      const url = new URL(location.href);
      if (url.searchParams.get("section") !== next) {
        url.searchParams.set("section", next);
        history.pushState(history.state, "", url);
      }
    }
    this.updatePageVisibility();
  }

  updatePageVisibility() {
    for (const container of this.shadowRoot.querySelectorAll("[data-page]")) {
      container.hidden = container.dataset.page !== this._page;
    }
    for (const link of this.shadowRoot.querySelectorAll("[data-section]")) {
      if (link.dataset.section === this._page) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    if (this._page === "homebase") this.updateStorageView();
    if (this._page === "cameras") this.updateCameraSnapshots();
    this.observeCameraSnapshots();
  }

  clearSnapshotPreviews() {
    for (const {url} of this._snapshotPreviews.values()) URL.revokeObjectURL(url);
    this._snapshotPreviews.clear();
  }

  placeSnapshot(card, url) {
    const image = document.createElement("img");
    image.alt = this._hass.states[card.dataset.entity]?.attributes?.friendly_name || card.dataset.entity;
    image.src = url;
    const preview = card.querySelector(".camera-preview");
    preview.replaceChildren(...[preview.querySelector(".snapshot-status"), image].filter(Boolean));
  }

  observeCameraSnapshots() {
    this._snapshotObserver?.disconnect();
    this._snapshotQueue.clear();
    if (this._page !== "cameras" || !this.isConnected || !globalThis.IntersectionObserver) return;
    this._snapshotObserver = new IntersectionObserver((entries) => {
      for (const {target, isIntersecting} of entries) {
        if (isIntersecting) this._snapshotQueue.add(target);
        else this._snapshotQueue.delete(target);
      }
      this.loadNextVisibleSnapshot();
    });
    for (const card of this.shadowRoot.querySelectorAll(".camera")) {
      if (card.dataset.available === "true" &&
          this._snapshotPreviews.get(card.dataset.entity)?.stamp !== card.dataset.stamp) {
        this._snapshotObserver.observe(card);
      }
    }
  }

  loadNextVisibleSnapshot() {
    if (!this.isConnected || this._page !== "cameras" || this._snapshotBusy) return;
    for (const card of this._snapshotQueue) {
      this._snapshotQueue.delete(card);
      this._snapshotObserver?.unobserve(card);
      const button = card.querySelector(".snapshot-button");
      if (!card.isConnected || !button || button.disabled || this._liveCameras.has(card.dataset.entity)) continue;
      void this.loadCameraSnapshot(card, button);
      break;
    }
  }

  render() {
    if (!this._hass) return;
    this._objectUrls.forEach((url) => URL.revokeObjectURL(url));
    this._objectUrls = [];
    this._rendered = true;
    const cameras = this.cameraEntities();
    const events = this._events.map((event) => {
      const when = event.start ? new Date(event.start).toLocaleString() : "Time unavailable";
      const ai = event.ai || {};
      const categories = (ai.categories || event.ai_categories || []).map((item) => `<span>${esc(item)}</span>`).join("");
      const linkedPeople = new Map((ai.ha_persons || event.ha_persons || []).map((person) => [person.name, person]));
      const recognizedPeople = (ai.recognized_people || event.recognized_people || [])
        .map((name) => {
          const person = linkedPeople.get(name);
          return person
            ? `<button class="recognized-person linked-person" data-person="${esc(person.entity_id)}" title="Open Home Assistant person${person.user_linked ? " (user linked)" : ""}">${esc(name)}</button>`
            : `<strong class="recognized-person">${esc(name)}</strong>`;
        })
        .join("");
      const aiImages = [...(ai.faces || []), ...(ai.crops || [])]
        .filter((item, index, items) => item.image_url && item.image_url !== event.thumbnail_url &&
          items.findIndex(other => other.image_url === item.image_url) === index)
        .map((item) => `<figure><button class="protected-image-load" data-image="${esc(item.image_url)}">AI image</button><figcaption>${esc(item.recognition || (item.recognized ? "recognized" : (item.categories || []).join(", ")) || "AI crop")}</figcaption></figure>`)
        .join("");
      const thumbnail = event.thumbnail_url
        ? `<button class="protected-image-load" data-image="${esc(event.thumbnail_url)}">Load thumbnail</button>`
        : `<div class="nomedia">${event.video_url ? "Saved HomeBase recording" : "No retrievable media"}</div>`;
      const media = `${thumbnail}${event.video_url ? `<button class="video-load" data-video="${esc(event.video_url)}">Load saved video</button>` : ""}`;
      return `<article class="event-card">
        <div class="media">${media}</div>
        <div class="event-copy"><div class="event-head"><strong>${esc(event.device_name || "Eufy camera")}</strong><time>${esc(when)}</time></div>
        <div class="chips">${categories || "<span>motion event</span>"}</div>
        ${recognizedPeople ? `<div class="recognized-people"><span>Recognized:</span>${recognizedPeople}</div>` : ""}
        ${aiImages ? `<div class="ai-images">${aiImages}</div>` : ""}
        <p>${esc(event.source)} · ${esc(event.storage)}${event.favorite ? " · favorite" : ""}${event.viewed ? " · viewed" : ""}</p>
        <details><summary>Complete AI details</summary><pre>${esc(JSON.stringify(ai, null, 2))}</pre></details></div>
      </article>`;
    }).join("");
    const live = cameras.map((camera) => {
      const status = this.snapshotStatus(camera);
      const stamp = camera.attributes?.snapshot_updated_at || "";
      return `<article class="camera" data-entity="${esc(camera.entity_id)}" data-stamp="${esc(stamp)}" data-available="${camera.attributes?.snapshot_available === true}">
        <div class="camera-preview"><span class="snapshot-status ${status.state}" title="${esc(status.label)}" aria-label="${esc(status.label)}"></span><span class="camera-placeholder">${camera.attributes?.snapshot_available ? "Loading latest snapshot…" : "No cached snapshot"}</span></div>
        <div class="camera-foot"><strong>${esc(camera.attributes?.friendly_name || camera.entity_id)}</strong><div><button class="snapshot-button">Latest snapshot</button><button class="live-button">Live</button><button class="more-button">Controls</button></div></div>
      </article>`;
    }).join("");
    const pages = this.availablePages();
    this._lastStorageMarkup = this._hass.user?.is_admin ? this.storageMarkup() : "";
    if (!pages.some(([page]) => page === this._page)) this._page = "cameras";
    const days = [[1, "24 hours"], [3, "3 days"], [7, "7 days"], [14, "14 days"], [31, "31 days"]];
    const historyField = (id) => `<label class="field">History<select id="${id}">${days.map(([value,label]) => `<option value="${value}" ${this._days === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>`;
    this.shadowRoot.innerHTML = `<style>
      [hidden]{display:none!important}
      .page-nav{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:5px;padding:5px;border:1px solid var(--divider-color);border-radius:13px;background:var(--card-background-color);margin:0 0 22px}
      .page-nav a{min-height:42px;display:grid;place-items:center;padding:0 8px;border-radius:8px;text-decoration:none;color:var(--secondary-text-color);font-weight:600;font-size:13px}
      .page-nav a[aria-current=page]{background:var(--primary-color);color:var(--text-primary-color)}
      .page-nav a:focus-visible,.admin-link:focus-visible{outline:2px solid var(--primary-color);outline-offset:3px}
      .page-actions{display:flex;align-items:end;gap:8px;flex-wrap:wrap;margin:0 0 16px}
      .page-actions input{min-height:42px;box-sizing:border-box;padding:8px;border:1px solid var(--divider-color);border-radius:8px;background:var(--card-background-color);color:var(--primary-text-color);font:inherit}
      .admin-link{display:inline-block;text-decoration:none;padding:10px 14px}

      .homebase-tables table{color:var(--primary-text-color)}.homebase-tables td.media{display:table-cell;min-height:0;aspect-ratio:auto;background:transparent}.homebase-tables button{color:var(--primary-text-color);background:var(--card-background-color);border:1px solid var(--divider-color);border-radius:9px;padding:9px;font:inherit;cursor:pointer}.homebase-tables #load-tables{background:var(--primary-color);color:var(--text-primary-color)}
      @media(max-width:720px){.homebase-tables table{min-width:0}.homebase-tables table,.homebase-tables tbody,.homebase-tables tr{display:block}.homebase-tables thead{display:none}.homebase-tables tr{margin:12px 0;border:1px solid var(--divider-color);border-radius:12px;padding:6px}.homebase-tables td,.homebase-tables td.media{display:grid;grid-template-columns:86px minmax(0,1fr);gap:8px;padding:9px;border:0;max-width:none;overflow-wrap:anywhere}.homebase-tables td::before{content:attr(data-label);font-weight:600;color:var(--secondary-text-color)}}
      .homebase-tables .table-scroll{max-width:100%;overflow:auto}.homebase-tables table{border-collapse:collapse;width:100%;text-align:left;min-width:650px}.homebase-tables td,.homebase-tables th{padding:12px;border-bottom:1px solid var(--divider-color);vertical-align:top}.homebase-tables summary{cursor:pointer;font-size:18px;font-weight:600;padding:16px 0}.homebase-tables .media{max-width:300px}.homebase-tables img,.homebase-tables video{width:240px;max-height:180px;object-fit:contain}.homebase-tables input{font:inherit;padding:10px;background:var(--card-background-color);color:var(--primary-text-color);border:1px solid var(--divider-color);border-radius:8px}.homebase-tables .load{margin-top:12px}.homebase-tables tr[hidden]{display:none}
      :host{display:block;min-height:100%;background:var(--primary-background-color);color:var(--primary-text-color);font-family:var(--paper-font-body1_-_font-family,system-ui);padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
      *{box-sizing:border-box}main{max-width:1500px;margin:auto;padding:20px}.hero{display:flex;justify-content:space-between;gap:18px;align-items:end;margin-bottom:18px}h1{font-size:clamp(25px,4vw,42px);margin:0}.sub{color:var(--secondary-text-color);margin:6px 0 0}.toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.field{display:grid;gap:5px;color:var(--secondary-text-color);font-size:13px}select,button{font:inherit}select,.load{height:42px;border-radius:11px;border:1px solid var(--divider-color);background:var(--card-background-color);color:var(--primary-text-color);padding:0 14px}.load{background:var(--primary-color);color:var(--text-primary-color);border:0;font-weight:700;cursor:pointer}.section{margin:24px 0 10px}.section h2{margin:0 0 4px}.live{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}.camera{padding:0;border:1px solid var(--divider-color);border-radius:16px;overflow:hidden;background:var(--card-background-color);color:var(--primary-text-color)}.camera-preview{position:relative;width:100%;aspect-ratio:16/9;display:grid;place-items:center;background:#05070a}.camera-preview img{width:100%;height:100%;object-fit:cover;display:block}.snapshot-status{position:absolute;z-index:2;top:10px;right:10px;width:13px;height:13px;border:2px solid #fff;border-radius:50%;background:#6f7b8d;box-shadow:0 1px 7px #000}.snapshot-status.current{background:#39d98a}.snapshot-status.stale{background:#ffb020}.snapshot-status.pending{background:#6f7b8d}.snapshot-status.down{background:#ff3b4f}.camera-placeholder{color:#8e98a9;font-size:13px}.camera-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px}.camera-foot>div{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:5px}.camera-foot button,.video-load{border:0;border-radius:9px;padding:8px 10px;margin:0;background:color-mix(in srgb,var(--primary-color) 16%,var(--card-background-color));color:var(--primary-color);font-weight:700;cursor:pointer}.events{display:grid;gap:14px}.event-card{display:grid;grid-template-columns:minmax(260px,40%) 1fr;border:1px solid var(--divider-color);border-radius:17px;overflow:hidden;background:var(--card-background-color)}.media{position:relative;background:#05070a;min-height:180px;display:grid;place-items:center}.media img,.media video{width:100%;height:100%;max-height:430px;object-fit:contain}.media .video-load{position:absolute;bottom:12px;left:12px;background:rgba(12,18,28,.86);color:#fff}.nomedia{color:#99a2b3}.event-copy{padding:16px;min-width:0}.event-head{display:flex;justify-content:space-between;gap:10px}.event-head time,.event-copy p{color:var(--secondary-text-color);font-size:13px}.chips{display:flex;flex-wrap:wrap;gap:6px;margin:11px 0}.chips span{padding:4px 8px;border-radius:999px;background:color-mix(in srgb,var(--primary-color) 15%,transparent);color:var(--primary-color);font-size:12px;font-weight:700}.ai-images{display:flex;gap:8px;overflow:auto;margin:8px 0}.ai-images figure{margin:0;min-width:84px}.ai-images img{width:84px;height:84px;object-fit:cover;border-radius:10px;background:#05070a}.ai-images figcaption{font-size:11px;color:var(--secondary-text-color);max-width:84px}details{border-top:1px solid var(--divider-color);padding-top:10px}summary{cursor:pointer;font-weight:650}pre{white-space:pre-wrap;word-break:break-word;color:var(--secondary-text-color);font-size:12px}.status{padding:24px;border:1px dashed var(--divider-color);border-radius:15px;color:var(--secondary-text-color)}.error{color:var(--error-color)}
      #guest-recordings li{margin-block:8px}#guest-recordings time{margin-inline-end:8px}#guest-recordings video{display:block;max-width:min(100%,680px);max-height:50vh;margin-block:8px}#guest-recordings a{display:inline-block;margin-block:4px}
      .homebase-tables td.media{display:table-cell;min-height:0;background:transparent;vertical-align:top}.record-media-actions{display:flex;flex-wrap:wrap;gap:6px;max-width:320px}.homebase-tables .media .video-load{position:static;margin:0}.connector-read{margin:8px 0 12px}
      .protected-image-load{border:0;border-radius:9px;padding:9px 12px;background:rgba(12,18,28,.86);color:#fff;font-weight:700;cursor:pointer}.recognized-people{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:8px 0;color:var(--secondary-text-color);font-size:13px}.recognized-person{border:0;padding:4px 9px;border-radius:999px;background:color-mix(in srgb,#39d98a 18%,transparent);color:#39d98a;font:inherit;font-weight:700}.linked-person{cursor:pointer;text-decoration:underline;text-underline-offset:2px}
      @media(max-width:720px){main{padding:14px}.hero{align-items:start;display:grid}.event-card{grid-template-columns:1fr}.live{grid-template-columns:1fr}.event-head{display:grid}.camera-foot{align-items:start;display:grid}.camera-foot>div{justify-content:flex-start}.camera-foot strong{padding:3px 0}}
      @media(max-width:720px){.homebase-tables .table-scroll table{min-width:0;width:100%}.homebase-tables .table-scroll td{padding:9px;border:0}.homebase-tables .table-scroll td.media{display:block;width:auto;max-width:none;min-height:0}.homebase-tables td.media::before{display:block;margin-bottom:6px}.homebase-tables button{white-space:normal;overflow-wrap:anywhere}}
    </style><main>
      <div class="hero"><h1>Baiamonte Eufy Security</h1></div>
      <nav class="page-nav" aria-label="Eufy Security pages">${pages.map(([page,label]) =>
        `<a href="?section=${page}" data-section="${page}" ${page === this._page ? 'aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
      <section class="section" data-page="cameras">
        <h2>Cameras</h2>
        <div class="page-actions"><label class="field">Find camera<input id="camera-filter" type="search"></label><button class="load" id="refresh-snapshots">Refresh snapshots</button></div>
        <div class="live">${live || '<div class="status">Waiting for Eufy camera entities.</div>'}</div>
      </section>
      <section class="section" data-page="events" hidden>
        <h2>Events</h2>
        <div class="page-actions">${historyField("days")}<label class="field">Index<select id="source"><option value="hybrid" ${this._source === "hybrid" ? "selected" : ""}>Cloud + HomeBase</option><option value="cloud" ${this._source === "cloud" ? "selected" : ""}>Account cloud</option><option value="local" ${this._source === "local" ? "selected" : ""}>HomeBase local</option></select></label><button class="load" id="load" ${this._loading ? "disabled" : ""}>${this._loading ? "Loading…" : "Load events"}</button></div>
        <p class="sub">${this._summary ? `${this._summary.count || 0} indexed events · ${esc((this._summary.local_homebase_models || []).join(", ") || "account index")}${(this._summary.warnings || []).length ? ` · ${(this._summary.warnings || []).map(esc).join(", ")}` : ""}` : "Choose a window and load prior events."}</p>
        <div class="events">${this._error ? `<div class="status error">${esc(this._error)}</div>` : this._loading ? '<div class="status">Loading events…</div>' : events || '<div class="status">No events loaded.</div>'}</div>
      </section>
      <section class="section" data-page="recordings" hidden>
        <h2>Recordings</h2>
        ${this._hass.user?.is_admin ? `<div class="page-actions">${historyField("recording-days")}</div>${this.homebaseTablesMarkup()}<section id="guest-recordings"></section>`
          : '<p>Saved clips are available from Events.</p>'}
      </section>
      ${this._hass.user?.is_admin ? `<section class="section" data-page="homebase" hidden><h2>HomeBase</h2><div id="storage-view">${this._lastStorageMarkup}</div></section>
      <section class="section" data-page="admin" hidden><h2>Admin</h2><a class="load admin-link" href="${bridgeAppPath}">Bridge status and discovery</a></section>` : ""}
    </main>`;
    this.shadowRoot.querySelector("#refresh-storage")?.addEventListener("click", event => this.refreshStorage(event.currentTarget));
    this.shadowRoot.querySelector("#load")?.addEventListener("click", () => this.loadEvents());
    for (const link of this.shadowRoot.querySelectorAll("[data-section]")) {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        this.selectPage(link.dataset.section);
      });
    }
    this.shadowRoot.querySelector("#camera-filter")?.addEventListener("input", (event) => {
      const query = event.currentTarget.value.trim().toLocaleLowerCase();
      for (const card of this.shadowRoot.querySelectorAll(".camera")) {
        card.hidden = !card.querySelector("strong").textContent.toLocaleLowerCase().includes(query);
      }
    });
    this.shadowRoot.querySelector("#load-tables")?.addEventListener("click", () => this.loadHomebaseTables());
    this.shadowRoot.querySelector("#record-filter")?.addEventListener("input", (event) => {
      const query = event.target.value.trim().toLocaleLowerCase();
      this.shadowRoot.querySelectorAll("[data-recording-row]").forEach((row) => {
        row.hidden = !row.textContent.toLocaleLowerCase().includes(query);
      });
    });
    this.shadowRoot.querySelector("#refresh-snapshots")?.addEventListener("click", (event) => this.refreshSnapshots(event.currentTarget));
    this.shadowRoot.querySelectorAll(".video-load").forEach((button) => button.addEventListener("click", () => this.loadVideo(button)));
    for (const [path, state] of this._savedVideos) this.updateSavedVideoControls(path, state);
    this.renderGuestRecordings();
    this.shadowRoot.querySelectorAll(".protected-image-load").forEach((button) => button.addEventListener("click", () => this.loadProtectedImage(button)));
    this.shadowRoot.querySelectorAll(".linked-person").forEach((button) => button.addEventListener("click", () => this.moreInfo(button.dataset.person)));
    this.shadowRoot.querySelectorAll(".camera").forEach((card) => {
      card.querySelector(".more-button")?.addEventListener("click", () => this.moreInfo(card.dataset.entity));
      card.querySelector(".snapshot-button")?.addEventListener("click", (event) => this.loadCameraSnapshot(card, event.currentTarget));
      card.querySelector(".live-button")?.addEventListener("click", (event) => void this.startLive(card.dataset.entity, event.currentTarget));
    });
    for (const card of this.shadowRoot.querySelectorAll(".camera")) {
      const preview = this._snapshotPreviews.get(card.dataset.entity);
      if (preview?.stamp === card.dataset.stamp) this.placeSnapshot(card, preview.url);
    }
    this.updatePageVisibility();
  }
}

customElements.define("baiamonte-eufy-security-panel", BaiamonteEufySecurityPanel);
