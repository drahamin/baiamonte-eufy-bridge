# Baiamonte Eufy Security

Home Assistant companion integration for **Baiamonte eufy Bridge**.

Version 9.6.54 is an in-place successor to `fuatakgun/eufy_security` 8.2.4. It deliberately retains
the `eufy_security` domain and entity unique-ID format, while replacing the visible product name,
documentation, diagnostics, and connection handling.

## Added in the Baiamonte companion

- WebSocket response timeouts instead of indefinitely stuck initialization.
- Safe handling of early device events and non-text WebSocket frames.
- No raw bridge messages, MFA values, captcha values, stream URLs, or config-entry data in logs.
- End-to-end bridge connection entity.
- Mega catalog research-coverage entity with verified, classified, unresolved, unique-ID, official
  catalog, schema, authentication, and compatibility-fallback attributes.
- Disabled-by-default structured AI diagnostic sensors that publish only object/array shape, keys,
  and field types; raw recognition values and writes are deliberately excluded.
- Privacy-safe downloadable Home Assistant diagnostics.
- Automatic version-2 config-entry migration and Baiamonte title adoption without entity churn.
- Input validation for raw JSON and log-level services.
- Background reconnect coalescing so one outage cannot schedule repeated reloads.

The integration expects the bridge WebSocket on port 3000 and its redacted diagnostics endpoint on
port 8097 by default.

## HomeBase evidence

The **Baiamonte Eufy Security** sidebar application combines a DVR-style live camera grid with an
authenticated evidence timeline. The `eufy_security.search_events` action backs the same UI and
is also available to automations. `source: hybrid` combines the authenticated account index with
a local HomeBase database query only when that station advertises the required command.

Responses include times, friendly device/station names, favorite/viewed state, protected media
URLs, and the complete useful structured AI result supplied by Eufy (including recognition state,
confidence/box/tracking data and HomeBase crop quality when present). Account identifiers,
encryption material, raw source URLs and HomeBase storage paths never leave the integration.
Historical thumbnails and clips are fetched on demand; clips are remuxed to browser-compatible
MP4 and remain behind Home Assistant authentication.

The S380 currently advertises the local database family. HomeBase Professional S1 uses the
account index until its separate local record protocol is directly observed and validated.

Automatic snapshot freshness is owned by Security for its complete current camera inventory. After event-cover recovery, the existing maintenance worker may take at most three old stills sequentially per 30-minute pass, with five-second gaps. It starts recovery after 18 hours to give the current inventory headroom before pictures become a day old. Failed attempts back off for two hours; user streams, busy Pro sessions, disconnected devices and retired registrations are skipped. Full-quality pixels and actual capture timestamps are retained.

Version 9.6.66 keeps direct still capture open for its full bounded packet budget, preserves a final complete access unit at timeout, and continues past damaged pre-keyframe packets. Decoder access is synchronized, pixels remain capped, and failed captures retain the previous image and timestamp.

## HomeBase Pro saved clips

With bridge 1.6.107 or newer, finalized Pro AIC records can be retrieved by retained record ID without a guessed storage path. This path is video-only and bounded to 120 seconds, 3,600 declared frames and an 8 MiB encoded transfer; the complete stream must decode before an MP4 is returned. An advertised recording is available on request, subject to the Pro connection and these limits. The companion serializes requests and caches four converted clips. It never opens live video to read a saved recording.
