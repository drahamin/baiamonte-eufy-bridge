## 9.6.110 — Cancel queued East 360 live previews

Allow the verified standalone East 360 to use the existing administrator-owned preview. Closing the requesting viewer cancels a pending start or stops its active stream.

## 9.6.109 — Direct owned live preview for HomeBase Pro wired cameras

Allow T8417 and T8419 connected to HomeBase Pro to use the existing administrator-owned, exclusive live-preview relay. Advertise support in the camera state.

## 9.6.108 — Keep saved-event refreshes pending and minimize diagnostics

Queue the latest pending detection per camera while saved media is busy. Preserve the existing session and cooldown limits. Export only allowlisted numeric and boolean settings in diagnostics. Request bounded HomeBase 3 paging for explicit recording dates.

## 9.6.107 — Refresh saved HomeBase event stills and show recent camera activity

After a real camera detection or ring, allow a bounded read of the exact camera’s stored HomeBase thumbnail with one retry while it becomes available. Keep live capture schedules and Guest permissions unchanged. Show recent camera activity separately from snapshot age and explicit connection loss.

## 9.6.106 — Schedule camera stills by power source and enable telemetry

Give wired cameras a one-hour still interval and battery and solar cameras a six-hour interval. A background capture on battery power requires a reported charge above 60%. Recent dated saved images count toward the interval. Keep the existing event refresh and capture limits, and log native dimensions when a scheduled still is saved. Enable supported read-only camera telemetry while preserving user-disabled entities.

## 9.6.103 — Give HomeBase Pro saved snapshots time to finish

Queue exact HomeBase Pro saved images within the existing refresh window and publish successful images as they arrive. Keep the existing fast deadline for other thumbnails and preserve newer cached frames when a stored read finishes late.

## 9.6.102 — Play and download archived Guest recordings

Add an administrator-only Guest recordings section and publish validated event stills through the existing image entity.

## 9.6.101 — Add a Guest camera inventory action option

Expose the Guest-only security-device inventory comparison through the existing administrator action.

## 9.6.100 — Add administrator HomeBase diagnostics

Add runtime actions for station status, saved-recording counts, storage and cloud inventory.

## 9.6.97 — Use the owned C31 decoder in the camera GUI

- Use the request-owned HomeBase Pro decoder for paired C31 live previews in the Home Assistant camera panel. The camera tile reuses the existing private media queue and closes only its own stream.

## 9.6.96 — Decode T8173 HomeBase Pro GUI previews directly

- Use the existing authorized preview and local encoder for an administrator’s T8173 preview. Keep live streams scoped to the requesting attempt and stop the source when the GUI closes.

## 9.6.95 — Verify video in the camera panel

- Prefer native RTSP for a standalone T8423 only when Home Assistant has an enabled device-reported source.
- Wait for the live player to decode an image. Restore the saved still and stop the session started by the panel if the preview fails or closes.

## 9.6.94 — Play already cached event recordings

- Offer a distinct authenticated cache-only route for validated saved MP4s. Cached playback never starts a station recording request, and a missing exact event returns unavailable.

## 9.6.93 — Single-attempt T8417 HomeBase Pro preview

- Add an administrator action that starts an exclusive T8417 HomeBase Pro stream, waits for local go2rtc readiness and retires relay failures without reopening the source.

## 9.6.83 — Preserve saved recording playback across panel refresh

- Keep playback requests and their result attached to the saved event across refreshed rows.
- Abort pending requests and dispose of media URLs when the panel closes.

## 9.6.76 — bounded HomeBase Pro saved-video availability

- Offer saved-video access for finalized Pro AIC records with valid retained record IDs, timestamps and frame counts, even when the Pro advertises no storage path. Requires bridge 1.6.107 or newer.
- Use the same strict retained bounds for advertising and retrieval. Ongoing, malformed and over-budget recordings stay unavailable through record-ID playback.
- Make supported clips available to the existing same-event vehicle frame sampler; preserve still fallback, human reviews, recognition names and camera refresh policies.

## 9.6.65 — 2026-12-08

- Read official product descriptions using app-aligned request fields, bounded gzip decoding, timeout fallback and account-isolated last-good data. Report these separately from numeric parameter catalogs; retain compatibility coverage.
- Re-exchange rejected signed-request keys once for 403/463 responses, with fresh signatures and existing authentication-change guards.
- Correct S380 storage reads to the station channel, ignore refused reports, and expose validated read-only drive/recording capacity, used/free GiB and percentage in HA and Security. Unsupported Pro storage requests are excluded.
- Preserve snapshots, named recognition, camera power/privacy settings and manual live viewing. Full successor relay/native RTC migration is not included.

## 9.6.61 — 2026-12-06

- Restrict the HomeBase table page to T8030/T9000 queries; standalone camera databases remain available through general event search. Avoid unrelated camera wakes and serial timeout queues.
- Accept provider-dated HomeBase latest-event images using the same validation and durable-cache ordering as cloud, push and Pro evidence.
- Includes 9.6.60's familiar-person name preservation when account and HomeBase descriptions of one recording merge, plus exact HA-person relinking. Does not assign roster identities to anonymous events.

## 9.6.60 — 2026-12-02

- Preserve familiar-person names from either source when merging duplicate recordings; keep incomplete event keys distinct.

## 9.6.59 — 2026-11-30

- Prefer Pro UTC start/end epochs over local display-time strings in recording and AI evidence. Preserve stable event IDs, legacy timestamp compatibility and provider subsecond precision.

## 9.6.58 — 2026-11-30

- Keep the bounded event worker alive after a malformed or prematurely delivered event; later pictures and recording replies must still be dispatched.
- Report authenticated local worker health and bounded error counts without querying cameras, exposing event data or logging media.

## 9.6.50 — 2026-11-28

- Wait up to 45 seconds for stream startup to cover the bridge's bounded 20-second first-video window. Keep snapshot decode and cleanup timeouts unchanged.

# Changelog

## 9.6.64

- Retain bounded startup video bursts long enough for direct still decoding. The fragment queue accepts up to 256 packets while keeping the existing 4 MiB lifetime input, 2 MiB packet, pixel, decoder-thread and capture-time limits. No camera settings or viewing policy changes.


## 9.6.63

- Recover up to two late or deferred products per 30-second discovery sweep, with bounded requests and failure backoff; keep existing product objects, snapshots and active sessions.
- Add recovered products to every entity platform without restarting HA; only explicit removal retires a product, and missing partial discovery never removes one.
- Expose bounded connection reasons in entity attributes and aggregate diagnostics; distinguish session closure from camera reachability.
- Hide known nonfunctional T81A0 speaker-volume and manual-brightness controls, retaining read-only measurements.


## 9.6.49 — 2026-11-24

- Keep snapshots with only a push receipt time eligible for bounded stored-image recovery.
- Use the same capture-time rule for the camera's refresh-needed status.

## 9.6.42 — 2026-11-06

- Use the exact Pro recording's embedded thumbnail, including firmware base64 whitespace/data URIs.
- Exclude conflicting latest-record images and recognition identities from older recording rows.

## 9.6.41 — 2026-11-06

- Add administrator HomeBase face-roster and recording-table views, protected media actions and HA person links.
- Add opt-in, bounded S380 recording-based person recovery without guessing identity.
- Return a retry warning for evidence queries during initialization and preserve unknown snapshot capture times.
- Distinguish bridge availability, inventory presence and active camera reachability.

## 9.6.40 — 2026-11-04

- Publish explicitly captured images after stream cleanup so an older stop/reconnect picture
  cannot replace the just-captured frame before publication.
- Wait for and verify the durable image bytes and capture time before reporting success, and
  rotate the camera image token after a successful commit.
- Reject a capture that finishes against a retired product during an integration reconnect.

## 9.6.39 — 2026-11-04

- Align Pro evidence waits with the bridge's bounded 60-second helper; the Security page no longer
  abandons a valid Pro roster/thumbnail query after 45 seconds.
- Bound Pro and other HomeBase queries independently, and avoid retrying the Pro through an
  unsupported direct P2P recording index after its supported helper fallback has completed.

## 9.6.38 — 2026-11-01

- Defer and replay the bridge's bounded pre-inventory event burst instead of letting an early
  connected event terminate the companion WebSocket worker during bridge restarts.
- Prefer a dated durable snapshot over an undated startup `push_cache` picture, retaining the fresh
  explicit/event image and its capture time across independent bridge and integration restarts.

## 9.6.37 — 2026-10-31

- Read the HomeBase Professional edge-AI person roster through the existing bounded WebRTC command
  session before loading events; this does not start any camera stream.
- Resolve event `person_id` values to enrolled HomeBase names and show recognized people directly in
  the Security evidence timeline.
- Match recognized names to existing Home Assistant `person.*` entities; the Security name opens the
  matched Person and reports whether that Person is linked to an HA user without exposing the user id.
- Keep face/person/group identifiers, storage paths and transport credentials behind the privacy
  boundary; ordinary Home Assistant state receives names and recognition results only.
- Continue loading events when firmware does not advertise the optional person roster.

## 9.6.36 — 2026-10-31

- Reuse an explicitly opened P2P camera source for a short, configurable grace period when a phone,
  dashboard, or TV reconnects, reducing repeated HomeBase handshakes without ever starting live
  video automatically.
- Bound the grace period to 0–30 seconds (8 seconds by default), cancel it immediately for an
  explicit stop, and release any warm source when the integration unloads.

## 9.6.35 — 2026-10-26

- Keep camera state rendering and product-event callbacks limited to bounded byte validation.
- Move optional JPEG enhancement to Home Assistant's executor only when a camera or image response is requested.
- Limit bridge inventory bootstrap to two products at a time while other Home Assistant integrations start.
- Prevent a large camera inventory from blocking Core's event loop during startup and reconnect bursts.

## 9.6.34 — 2026-10-25

- Include the assigned HomeBase AIC/local evidence index in missing-camera recovery while retaining station-and-camera serial scoping.

## 9.6.33 — 2026-10-25

- Extend only missing-camera serial recovery to one year for quiet solar cameras whose official app cover can be months old.
- Add bounded evidence-thumbnail failure totals to the non-live refresh response.

## 9.6.32 — 2026-10-25

- Use the shared defensive snapshot decoder during quiet-camera recovery so an empty bridge picture cannot interrupt the estate-wide maintenance pass.

## 9.6.31 — 2026-10-25

- Recover missing quiet-camera stills by immutable device serial from up to 31 days of authenticated event evidence.
- Keep targeted recovery rate-limited and non-live, with diagnostic query and match totals.

## 9.6.30 — 2026-10-25

- Repair explicit still capture after an interrupted P2P start leaves the bridge session in a stale
  preparing state. Recovery remains user-triggered, serialized and bounded; automatic camera-card
  polling continues to use retained event images only.

## 9.6.23 — 2026-10-24

- Ship with Baiamonte eufy Bridge 1.6.41 after a current SDK, device-capability, dependency and
  security audit; entity IDs and the explicit-only livestream policy remain unchanged.
- Confirm model-safe controls for the connected T8134, T8171 and T8442 cameras against the newest
  available protocol evidence without exposing unsupported PTZ, spotlight or night-vision actions.

## 9.6.22 — 2026-10-15

- Recover cleanly from WebSocket transport-error frames so the coordinator can reconnect without
  leaving an unhandled receive-task exception or unavailable entities.
- Expose Eufy camera and wall-camera lights as native Home Assistant light entities while retaining
  the former switch entities, hidden by default, for existing automations.

## 9.6.21 — 2026-10-07

- Refresh authenticated cloud evidence every 30 minutes and reconcile HomeBase Pro AIC evidence
  every two hours, using a seven-day window for quiet cameras without starting livestreams.
- Match event snapshots to cameras by serial or unambiguous station channel before using names, so
  account splits and renamed devices cannot leave cards stale or attach evidence to the wrong camera.
- Reuse an unchanged event image instead of downloading it again, and recognize current-app cloud,
  cover and thumbnail field spellings when selecting the newest saved still.

## 9.6.20 — 2026-09-23

- Report the installed companion version consistently in diagnostics and documentation.

## 9.6.19 — 2026-09-23

- Fall back to the HomeBase Professional's direct, read-only station database index when its
  optional AIC/WebRTC evidence view is unavailable, while preserving any successful account and
  AIC evidence already collected.
- Reserve part of the bounded evidence-query budget for that native fallback so a slow optional
  Pro endpoint cannot consume the entire request window.

## 9.6.18 — 2026-08-31

- Keep cached camera frames and tokenized image URLs current on product-scoped
  events. Explicit snapshot captures now notify only that camera's entities plus
  the coalesced bridge cache instead of relying on an estate-wide refresh.

## 9.6.17 — 2026-08-31

- Route property events only to entities belonging to the affected Eufy
  product. This removes estate-wide writes for a single camera event while
  preserving all entities, state detail, bridge diagnostics and snapshot cache.

## 9.6.16 — 2026-08-31

- Coalesce property-event bursts into one Home Assistant entity refresh per
  second. Product values remain current in memory while avoiding thousands of
  redundant entity writes that could briefly disconnect dashboard clients.

## 9.6.15 — 2026-08-31

- Keep bridge command results on the primary WebSocket path while coalescing
  repetitive device events on a bounded cooperative worker. This prevents a
  large Eufy account from starving Home Assistant's HTTP and app event loops.
- Pace initial bridge inventory at two products at a time and defer any single
  product that cannot answer within 20 seconds. This avoids reconnect bursts,
  keeps setup bounded, and preserves every responsive device and feature.

## 9.6.11 — 2026-08-29

- Advertise controlled playback for cameras that provide explicit P2P start/stop commands while keeping stream discovery side-effect free.
- Permit always-on local RTSP sources when the general Home Assistant stream-worker option is disabled, without automatically waking P2P cameras.

## 9.6.10 — 2026-08-28

- Bound reconnect inventory traffic on large camera accounts by keeping each
  camera's property, metadata, command and streaming-capability reads
  sequential inside the existing four-camera concurrency limit. This avoids
  event-loop starvation without removing devices or features.

## 9.6.9 — 2026-08-27

- Fetch each product's independent inventory and camera-status records concurrently
  while preserving the existing four-product limit. This prevents large accounts
  from remaining in **Initializing** solely because serial bridge reads exceed the
  three-minute setup deadline.

## 9.6.8 — 2026-08-27

- Keep the authenticated Security page and its configured sidebar visibility
  independent of bridge inventory initialization and reconnect retries.
- Remove the panel only when the integration is disabled or deleted, rather than
  during a normal options reload.

## 9.6.7 — 2026-08-27

- Add a **Show Baiamonte Eufy Security in the sidebar** integration option.
  Hiding it removes only the left-menu item; the authenticated Security page,
  entities, services, and bridge connection remain available.

## 9.6.6 — 2026-08-27

- Automatically expose an enabled HomeBase RTSP source to native Home Assistant camera cards, providing current local video without waking or retaining a P2P session.
- Recover contrast and color from low-dynamic-range Eufy event covers and apply bounded sharpening before serving dashboard stills, while leaving live streams untouched.
- Cache the enhancement by source bytes and skip large or invalid media so repeated Home Assistant card loads add negligible CPU or memory pressure.

## 9.6.5 — 2026-08-27

- Normalizes durable snapshot provenance when Home Assistant restores the same
  cached frame across repeated Core restarts, preventing recursive
  `disk_cache:` prefixes while preserving the original evidence source.

## 9.6.4 — 2026-08-26

- Read HomeBase Pro snapshot fields from history, `latest_update`, and nested
  `latest_update.event` records, including camel-case firmware spellings.
- Prefer the Pro's signed cloud snapshot and fall back across local thumbnail and
  crop paths instead of failing after the first unavailable source.

## 9.6.3 — 2026-08-26

- Resolve a renamed HomeBase Pro doorbell snapshot when the current account has
  exactly one doorbell and AIC evidence has exactly one distinct doorbell label.
  This covers the Miami `Front Door Doorbell` to `Office Doorbell` rename without
  risking another camera's evidence being assigned to it.

## 9.6.2 — 2026-08-26

- Add an explicit **Capture camera snapshot** entity action that obtains one frame
  through a bounded P2P session, always stops the session, and notifies the
  coordinator so the verified frame is token-rotated and durably cached.
- Keep dashboard image requests non-live and preserve the previous image whenever
  a camera cannot deliver a replacement frame.

## 9.6.1 — 2026-08-26

- Keep the last verified camera and image frame when a device emits an empty or
  malformed picture update, and rotate Home Assistant's camera-proxy token as soon
  as a valid frame changes so mobile dashboards retry previously blank previews.

## 9.6.0 — 2026-08-26

- Resolve HomeBase Professional evidence to cameras by station channel when current
  firmware omits a camera serial, covering the four T8173 cameras, dock camera, and
  Office Doorbell pattern observed in Miami.
- Add a coalesced **Refresh snapshots** action to the companion page and an
  authenticated aggregate diagnostic endpoint. Both use cloud/Pro event indexes,
  refresh the durable cache, and explicitly start zero live streams.
- Run the first safe index refresh one minute after startup, then every 24 hours.
  Preserve all existing staggered tile loads and bounded image validation.
- Accept both snake-case and camel-case AIC fields for event IDs, channels,
  timestamps, thumbnail/cloud paths, AI crops, and saved recordings.

## 9.5.9 — 2026-08-26

- Integrate the current iPhone HomeBase Professional AIC event collections into
  hybrid history, protected thumbnails/video, complete useful AI evidence, and
  the serialized snapshot cache.
- Prefer Pro AIC evidence over older account/local duplicates while keeping complex
  AI objects in the dashboard rather than unsafe scalar Home Assistant entities.

## 9.5.8 — 2026-08-26

- Persist each valid Eufy event snapshot in an atomic, serial-hashed on-disk cache
  under Home Assistant `.storage`, bounded to one image per camera and 10 MB each.
- Restore cached camera images and their known timestamps before entities are
  created, so native Security dashboards and the companion retain previews across
  independent Core and bridge restarts.
- Coalesce push/property bursts into one non-blocking cache writer; newer
  HomeBase/account thumbnails and push event images automatically replace the
  durable copy without opening live streams.
- Align Camera and Event Image entities on the same bytes, availability,
  timestamp, source, and connection state. Missing images now remain honestly
  unavailable instead of appearing as a synthetic one-pixel placeholder.

## 9.5.7 — 2026-08-26

- Load camera snapshots independently from the evidence timeline so a slow
  HomeBase query cannot leave every tile stuck at **Loading latest snapshot**.
- Do not query local HomeBase databases automatically when the panel opens.
  Full hybrid history remains available through the explicit **Load events** action.
- Limit manual local evidence indexing to one HomeBase request at a time and
  convert individual account/base failures into visible warnings instead of
  failing the entire timeline.
- Add a 15-second deadline to every tile request so one unavailable image cannot
  block the remaining camera queue.
- Remove scheduled P2P/FFmpeg snapshot capture after it was proven to starve Core
  on a camera-heavy account. Daily refresh uses the safe account event index,
  HomeBase-backed event metadata, and cached push images only.
- Use a neutral status light while checking a camera and improve the narrow-phone
  action layout.

## 9.5.6 — 2026-08-26

- Never start live video from Home Assistant camera-image polling or dashboard
  loading. Tiles show the newest available snapshot; interactive P2P starts only
  from **Live**, while the daily stale-image fallback may capture one bounded frame.
- Prevent Home Assistant's automatic stream probe from starting P2P as well;
  native playback may attach only after a user has explicitly opened a source.
- Automatically build a 24-hour hybrid account/HomeBase evidence index and choose
  each camera's newest matching event thumbnail first, falling back to its cached
  push snapshot before the scheduled one-frame capture fallback is considered.
- Query HomeBase snapshot indexes through a four-wide, per-endpoint bounded queue
  with a 45-second overall deadline, so offline storage does not hold the UI.
- Advertise Eufy camera entities as snapshot-only to native HA cards, preventing
  their background `play_stream` probes; the companion's **Live** action remains.
- Overlay each snapshot with green/current, amber/stale-or-unknown, or red/offline
  status and expose the precise snapshot age in its tooltip.
- Refresh the hybrid cloud/HomeBase thumbnail index every 24 hours (first pass is
  delayed five minutes after startup), validate image bytes, and update camera
  snapshots before considering a camera wake-up.
- If every non-live source is missing or older than 24 hours, refresh cameras
  strictly one at a time with a short P2P session, capture one frame, and stop it
  immediately under hard start/capture/cleanup deadlines.

## 9.5.5 — 2026-08-26

- Bound MJPEG media startup and always stop its Eufy P2P source when the browser
  disconnects or a camera opens without delivering playable bytes. A missing
  model-specific media path can now fail one tile without wedging Home Assistant.

## 9.5.4 — 2026-08-26

- Keep companion proxy sessions separate from Home Assistant's persistent stream
  workers, and stop any native worker immediately when the Eufy P2P/RTSP source
  ends. This prevents a failed go2rtc path from retrying indefinitely.

## 9.5.3 — 2026-08-26

- Prevent Home Assistant device and camera pages from starting every Eufy P2P
  livestream simultaneously. Event thumbnails are returned from cache immediately
  and uncached cameras refresh through one account-wide capture slot.
- Treat an already-running Eufy livestream as a recoverable snapshot condition
  instead of failing the camera image HTTP request.
- Align live-view lifecycle with Eufy's Android surfaces: one feed on phones, up
  to four on E10-sized displays, five-minute session expiry, and stream cleanup
  when the tab is hidden, closed, or the evidence query is refreshed.
## 9.5.2 — 2026-08-25

- Start Eufy P2P automatically when Home Assistant's native camera player requests HLS, fixing
  blank video in standard Miami camera cards as well as the companion DVR page.
- Contain expired stream-retry failures so a missing bridge acknowledgement cannot escape from a
  background task or delay camera HTTP cleanup.

## 9.5.1 — 2026-08-25

- Load camera snapshots automatically in a single-file queue with a two-second gap. Manual
  refreshes share the same one-at-a-time gate, while live streams remain explicit, preventing a
  large camera inventory from saturating P2P.
- Degrade an unavailable account index to the compatible local HomeBase index with a visible
  warning instead of failing the entire evidence query.
- Start and stop the Eufy P2P session around dashboard live view, instead of asking Home
  Assistant to play an idle camera source.
- Migrate the legacy `no_stream_in_hass` option off so native HLS video is available on existing
  Miami and Baiamonte entries.
- Discover large camera inventories through a four-at-a-time bridge queue and abandon a wedged
  inventory after three minutes, preventing Eufy setup from blocking Home Assistant startup.

## 9.5.0 — 2026-08-25

- Add an authenticated Baiamonte Eufy Security application with a responsive DVR-style live
  camera grid and a 1–31 day HomeBase/account evidence timeline.
- Expose complete useful AI analysis in service responses and the Evidence UI: categories,
  recognized/stranger results, confidence and box/tracking fields when supplied, HomeBase crop
  quality and timestamps. Continue excluding account IDs, cipher material and transport paths.
- Add protected thumbnail and saved-recording endpoints. Recordings use Eufy's encrypted P2P
  download command and are remuxed to seekable MP4 inside Home Assistant; media is never copied
  to `/config/www` or made anonymously accessible.
- Correct the companion's camel-case capability checks for S380 local database and thumbnail
  commands, and bound concurrent recording/image downloads and in-memory media caches.

## 9.4.1 — 2026-08-25

- Expose the HomeBase Professional backup battery, LTE signal/band/registration and modem
  firmware as normal read-only diagnostics.
- Add disabled-by-default, values-redacted structure sensors for SIM-slot and eMMC/HDD status,
  plus a response-producing storage refresh action that never formats or mutates a disk.
- Accept both the bridge's historical camel-case and normalized station command capability names,
  and send the exact date format required by local S380 record queries.

## 9.4.0 — 2026-08-25

- Add a response-producing `search_events` service for the authenticated recording index and
  locally indexed S380 recordings, with hybrid deduplication and bounded date/result filters.
- Preserve AI event usefulness as person, face, vehicle, pet, package, sound, crying and motion
  categories while excluding raw storage paths, cipher material, URLs, face/person IDs,
  coordinates and confidence payloads.
- Gate local HomeBase database queries on the exact station commands advertised at runtime, so
  the S380 can use its proven local index while the newer T9000 Professional safely falls back to
  the account index until its distinct local protocol is identified.

## 9.3.4 — 2026-08-25

- Keep `stream_source()` side-effect-free because Home Assistant probes it while adding every
  camera for WebRTC support; explicit Start P2P remains the only live-stream start path.
- Retain on-demand snapshot capture, truthful failed-start errors, neutral empty event images, and
  T8134 control filtering from 9.3.2–9.3.3.

## 9.3.3 — 2026-08-25

- Report a failed P2P or RTSP media handshake as a real Home Assistant service error instead of
  returning success while the camera remains idle.
- Suppress three generic AI detection switches on T8134 that its native Solo Camera command enum
  cannot accept; Human and All Other Motion controls remain available.

## 9.3.2 — 2026-08-25

- Start advertised P2P streams on demand for Home Assistant live-view and snapshot requests,
  capture a fresh frame, and stop short-lived snapshot streams cleanly.
- Return a valid neutral image while no Eufy event image is cached so device-page image requests
  do not fail with HTTP 500; the availability attribute remains authoritative.

## 9.3.1 — 2026-08-25

- Make P2P stream stopping idempotent when the camera is already idle.
- Disambiguate camera and station command buttons on merged device pages and label station
  connectivity as an on-demand P2P session rather than device availability.
- Replace the unknown raw event-image URL sensor with a privacy-safe Available/Waiting status.

## 9.3.0 — 2026-08-25

- Adds a privacy-safe stable device key and property identifier to normal Eufy entities so trusted local dashboards can join related state without serial numbers or editable entity-name assumptions.
- Publishes cached event-image availability independently of its timestamp state, restoring persistent evidence cleanly after restarts.
- Removes the unused malformed device-tracker stub; no configured platform or entity is removed.

## 9.2.1 — 2026-08-25

- Keep readable/writable catalog properties available as disabled-by-default diagnostic sensors
  while their writable controls remain the authoritative configuration entities. This restores
  compatibility with Home Assistant 2026.8, which rejects SensorEntity instances in the config
  category.

## 9.2.0 — 2026-08-25

- Add disabled-by-default diagnostic sensors for complex AI objects. Their states and attributes
  expose only structure, collection sizes, keys, and field types—never recognition results, IDs,
  coordinates, URLs, or writable controls.
- Distinguish effective native read catalogs from Eufy-issued descriptor requests in the bridge
  coverage entity.
- Force complex writable objects into disabled-by-default diagnostic sensors so Home Assistant
  never mistakes their schema visibility for a normal configuration control.

## 9.1.1 — 2026-08-25

- Publish privacy-safe camera capability flags so dashboards can render PTZ,
  preset, calibration, streaming and quick-response controls only where the
  connected model advertises them.
- Keep device identifiers, stream URLs and raw bridge payloads out of the new
  capability contract.

## 9.1.0 — 2026-08-25

- Expose every writable AI, notification, tracking, lighting, delivery-guard, and PTZ-related
  property currently advertised by the connected Baiamonte and Miami device inventories.
- Add native Home Assistant text controls for writable schedule strings.
- Reject PTZ, preset, and calibration service calls when the target camera does not advertise the
  required command, instead of sending a doomed request.
- Mark camera entities unavailable when the bridge disconnects and fail in-flight requests
  immediately so independent bridge restarts recover without a 30-second timeout backlog.
- Replace raw debug property values with disabled-by-default, privacy-safe property-name and
  command capability summaries.

## 9.0.3 — 2026-08-25

- Declare the integration as config-entry-only for current Home Assistant configuration-schema
  validation.

## 9.0.2 — 2026-08-25

- Treat normal WebSocket close frames as shutdown instead of transport failures.
- Remove device events, property dictionaries, serial numbers, stream URLs, raw bridge commands,
  relay response bodies, and image data from exception and debug-log paths.

## 9.0.1 — 2026-08-25

- Import stream timing constants from their defining module instead of relying on an upstream
  implicit re-export, restoring camera platform initialization under Home Assistant 2026.8.

## 9.0.0 — 2026-08-25

- Rebrand the Home Assistant integration as **Baiamonte Eufy Security** while retaining the
  `eufy_security` domain and all established entity unique IDs.
- Adopt existing version-1 config entries in place and retitle them without registry churn.
- Incorporate the Baiamonte WebSocket initialization recovery and bounded command-response waits.
- Prevent repeated reconnect reloads and cleanly cancel pending bridge requests on unload.
- Remove raw payload, stream URL, config-entry, captcha, and MFA logging paths.
- Add bridge connectivity and Mega catalog research-coverage diagnostic entities.
- Add privacy-safe Home Assistant diagnostics and validated bridge-level services.
- Remove two unused third-party Python requirements and repair upstream undefined references.
