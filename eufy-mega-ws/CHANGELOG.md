## 1.6.235 — Page explicit HomeBase 3 recording days

For an explicit configured HomeBase 3 recording date, continue a capped history read using the existing authenticated station table route and descending record IDs. Reject stalled, over-budget, or refused reads without presenting partial rows as a complete day.

## 1.6.234 — Unblock standalone floodlight capture after reconnect

Skip expired T8423 queue entries without consuming the dispatch slot for the
next valid command. Keep acknowledgement ordering, timeouts and Guest behavior
unchanged.

## 1.6.233 — Refuse redirects on the regional Guest event lookup; drop node-schedule

The ordinary regional event-list request followed redirects, unlike the one-shot probe and the other security-gateway calls. Reject them for this route and treat any 3xx status as a rejection, even with a success body, so a redirect cannot carry the signed body or auth token to another host. A redirect is also final before the identity-recovery decision: a 3xx that carries a retryable vendor code is not resent. Redirect rejection is a separate option from the single-attempt flag, so the ordinary lookup keeps its one identity-recovery retry. The probe, request fields, account and results are unchanged.

The production dependency audit began failing on `cron-parser` (GHSA-r9w7-75q6-r884, fixed in 5.10.1), pulled in by `node-schedule`. The client used `node-schedule` only to run the auth-token renewal once at a fixed date, never with a cron expression, and `node-schedule` cannot take cron-parser 5. Replace it with a small one-shot timer that chains delays past the Node timer limit, never runs a date that is not in the future, does not keep the process alive, and logs a failed renewal instead of leaving it unhandled. Renewal timing is unchanged.

## 1.6.232 — Report which account forms a Guest HomeBase membership carries

A HomeBase can reject the Guest saved-download command with `-104 INVALID_ACCOUNT` after every cloud and scope check passes. Log, once per saved-download setup, whether the Guest membership reports a station selector, whether it differs from the Guest member id, and whether a short user id exists. Presence and equality only, with no identifiers. The saved-download command, its account, the membership check, the cipher lookup and retry behavior are unchanged.

## 1.6.231 — Report Guest saved-recording admission

Use the Guest download parser to classify recording eligibility. Record fixed reasons when a matching push cannot enter the saved-download queue or is skipped before dispatch. Keep the existing Guest account, camera, hub, channel, freshness, and archive validation checks. Do not log recording references or identifiers.

## 1.6.230 — Report Guest push listener liveness

While the continuous Guest push listener is registered, log counts every 15 minutes: pushes received, those for the exact camera, those for other devices, minutes since the last push, and whether the socket is open. Include the received count when the listener ends. Counts only, with no identifiers, payloads or media requests, and no change to registration, filtering, download admission or retries.

## 1.6.229 — Recover expired cached snapshots in Recents

If a cached image changed after the camera list loaded, read the latest cache reference for that exact camera and retry the preview once. Keep the administrator ingress check, revision match and cached-only image source.

## 1.6.228 — Read HomeBase membership for the Guest clip archive

The continuous Guest archive never read the S380 membership, category or cipher selector from inventory. Those were collected only for the date catalog and the one-shot saved download. Every alert therefore stopped at `station_scope_unconfirmed` before a download was sent. Collect them for the archive too. When a download still cannot start, log fixed blocker reasons with no identifiers.

## 1.6.227 — Separate pages for camera and bridge administration

Keep the existing Supervisor ingress session when opening recordings. Show one bridge section at a time. Use recent rows to jump to each camera’s single snapshot card. Companion 9.6.105 separates Cameras, Events, Recordings, HomeBase, and Admin, and fetches cached camera previews only when visible.

## 1.6.226 — Classify HomeBase Pro saved-image failures

Report fixed worker failure stages and separate requests that received no reply, received an unmatched reply, or received an invalid image. Keep private storage paths and raw worker output out of diagnostics. Companion 9.6.104 rejects conflicting camera identities when refreshing saved stills.

## 1.6.225 — Camera, recent snapshot, and discovery views

Show cameras and recent cached snapshots through administrator ingress. Add the saved-recordings viewer link and surface read-only Mega discovery, station capabilities, and E10 OTA results alongside the original diagnostics.

## 1.6.224 — Responsive bridge admin dashboard

Organize bridge status, HomeBase, devices, and diagnostics into sections. Add manual refresh and improve navigation and table readability on narrow screens.

## 1.6.223 — Archive completed Guest event clips

Add opt-in, bounded storage for complete acknowledged Guest clips and native-resolution snapshots from fresh, exact-camera alerts.

## 1.6.222 — Add S380 inventory details and distinguish saved-download outcomes

Report validated cloud-reported model and versions for one exact HomeBase. Require a successful command acknowledgment, video and the end marker before reporting a Guest saved transfer as successful.

## 1.6.221 — Verify the Guest camera in security inventory

Compare the configured camera, parent and channel against the existing Guest account’s security-device list. Report only match status and counts.

## 1.6.220 — Add HomeBase inventory diagnostics

Report exact-station presence through the existing primary or separate Guest cloud session. Return fixed statuses and counts.

## 1.6.219 — Classify the Guest HomeBase descriptor request as home inventory

Send the existing device-relation category on the opt-in Guest descriptor check. Preserve the request body, primary-account callers, listener, and camera behavior.

## 1.6.218 — Explain unavailable Guest HomeBase descriptors

Report the fixed failure reason and, when known, request stage and numeric response codes. Keep names, identifiers, credentials and response text out of the diagnostic. No media requests or changes to discovery, listener behavior or retry policy.

## 1.6.217 — Check Guest HomeBase details when inventory omits its name

When the configured Guest identity check has an exact S380 and camera channel but cannot confirm the station name, run one read-only device details lookup through that Guest session. Use a known Home scope where available and compare only the exact parent. Report the result and scope without IDs, names or media requests.

## 1.6.216 — Verify the HomeBase reported for a Guest camera

Add an opt-in comparison against the HomeBase name in the existing Guest per-Home inventory. Report the match without logging names, device identifiers or channels. The check does not start media or change listener behavior.

## 1.6.215 — Complete live startup before requesting video

- Wait for the HomeBase Pro call acknowledgment and local ICE signaling before issuing the single T8214 live start.
- Keep valid TURN grants received after the first native media response. Confirm relay permissions, retry one failed native media permission, and report sanitized permission outcomes.

## 1.6.214 — Extend HomeBase Pro WebRTC live coverage

Route paired T8222-Z, T8134, and T8173 cameras through a single bounded HomeBase Pro WebRTC preview worker. Keep T8173 still capture on its separate negotiation path.

## 1.6.213 — Use HomeBase Pro WebRTC for T8214 live preview

Route T8214 doorbells paired with HomeBase Pro through one bounded WebRTC worker for live preview. Use the existing station media-slot checks and redacted diagnostics.

## 1.6.212 — Use HomeBase Pro WebRTC for T8419 live preview

Route T8419 cameras paired with HomeBase Pro through one bounded WebRTC worker for live preview. Use the existing HomeBase slot checks and redacted video diagnostics.

## 1.6.211 — Preserve Back Patio live video through resolution changes

- Keep the HomeBase Pro T8417 live stream open when packet dimensions change within the same codec.
- Record fixed counters for resolution changes, rejected profiles, peer failures, and signaling closures.

## 1.6.210 — Add an opt-in standalone S100 saved-recording trial

- Read an exact saved recording from one configured, owner-authenticated standalone S100 (T84A1).
- Require the camera's own archive row, the transfer finish, bounded picture timing, and a clean H.264 decode before playback.
- Keep the existing E30 reader. The trial starts disabled and does not fetch recordings in the background.

## 1.6.209 — Recognize the E10 reason-only OTA reply

- Treat a successful E10 reply containing only a string reason as a response without a package offer. Preserve the reason field's type for diagnostics and omit its value.

## 1.6.208 — Describe and read E10 OTA reply envelopes

- Report only bounded field names and types from the decrypted targeted OTA reply. Distinguish missing response data and empty objects from unrecognized replies.
- Resolve supported OTA records nested in Mega's data, result, and payload envelopes. Continue checking exact-device scope before saving a package.

## 1.6.207 — Report the targeted E10 firmware lookup

- Report the targeted Smart Display E10 OTA result separately from the batch lookup, including available HTTP and vendor status codes and whether an exact-device package was offered.
- Save offered full E10 firmware packages without installing them. Report the file SHA-256 and whether the vendor-provided size and MD5 matched.

## 1.6.206 — Keep the Guest push listener active between updates

- Add an opt-in continuous listener mode. Keep a registered connection past the diagnostic window and recover from disconnects with backoff, while preserving the one-shot saved-file test and exact Guest scope.

## 1.6.205 — Observe one guest S380 saved-file download

- Add an opt-in, single-use saved-file observation using a fresh, exact Guest push and verified station membership. Preserve the provider's HDD path and report acceptance, video bytes, and the station end marker without writing partial media.
- Publish validated Guest push thumbnails through the existing saved-image path when the provider supplies one.

## 1.6.204 — Select T8173 HomeBase Pro still recovery from the connection stage

- Keep the nominated relay transport for a pre-capture DTLS client stall and retry with DTLS 1.2. Use the existing alternate relay if ICE fails before connecting. Preserve fingerprint validation, native JPEG size and single capture dispatch.

## 1.6.203 — Preserve whole DTLS records in HomeBase Pro handshakes

- Upgrade the packaged aiortc to 1.17.2 so the UDP writer sends complete DTLS records in MTU-sized datagrams. Keep the T8417 live DTLS 1.2 profile, fingerprint checks and existing station routing.

## 1.6.202 — Use DTLS 1.2 for T8417 HomeBase Pro live

- Restore UDP TURN for the single T8417 HomeBase Pro live attempt and start with the smaller DTLS 1.2 handshake. Preserve relay-only ICE, certificate fingerprint verification, and no camera-direct fallback.

## 1.6.201 — Use TCP TURN for T8417 HomeBase Pro live

- Prefer TCP for the single authorized T8417 live call after relay ICE over UDP connected without completing DTLS. Keep certificate verification, relay-only ICE, and the existing no-fallback behavior.

## 1.6.200 — Align T8417 live negotiation with the HomeBase Pro portal

- Use relay-only ICE and send the portal answer while candidates gather for T8417 live video through HomeBase Pro. Acknowledge only the accepted call and retain sanitized web live counters.

## 1.6.199 — Route T8417 HomeBase Pro live video through portal WebRTC

- Start the T8417 attached to a T9000 through one station portal call without using the direct-camera, C31-native or legacy P2P video paths.

## 1.6.198 — Prevent HTTP retry crash during bridge startup

- Use Got 14.6.6 in the packaged bridge so a late network retry cannot reopen a settled request and terminate the add-on.

## 1.6.197 — Measure saved playback reassembly

- Report bounded recording input and reassembled byte counts, numeric link and command counts, and receiver timer status in saved playback failure diagnostics.

## 1.6.196 — Match HomeBase Pro portal signalling for T8173 stills

- Answer T8173 still calls with full SDP for call and compact JSON for scall, regardless of the incoming offer format.
- Use the portal DTLS role for compact offers, acknowledge the hub's acceptance at status 200, and signal the end of local candidates. Keep the relay gate and fingerprint verification.

## 1.6.195 — Require the HomeBase Pro relay for T8173 stills

- Require a local TURN relay for T8173 stills and report nominated pair types as numeric categories (0 unknown, 1 host, 2 server-reflexive, 3 peer-reflexive, 4 relay).
- Retry once on the same relay transport with DTLS 1.2 for a peer decode alert before capture dispatch. Keep fingerprint checks and the existing alternate TCP setup path.

## 1.6.194 — Keep T8173 still offers and trickle ICE in step

- Preserve inline candidates in compact T8173 still offers and send the SDP answer before local TURN gathering completes.
- Report numeric candidate, ICE and DTLS outcomes for both still attempts while keeping the existing pre-dispatch retry limit.

## 1.6.193 — Recover T8173 HomeBase Pro still connection setup

- Try the alternate TCP relay once after a granted T8173 still connection stalls before dispatch.
- Block late capture dispatch on the abandoned connection before releasing its signed call.

## 1.6.192 — Measure HomeBase Pro saved playback boundaries

- Count fixed playback command types and receiver-generated packets. The diagnostic reports sizes and counts without transmitting receiver packets or classifying their purpose.

## 1.6.191 — Report Guest recording-path checks

- Report allowlisted path structure and independent flags for the supported root, camera folder, notification channel, month prefix, filename stamp, extension, and layout.
- Keep the existing Guest observation passive. Log fixed categories and booleans without retaining recording locators or requesting media.
- For T8173 HomeBase Pro still setup, keep reading remote ICE candidates while gathering local candidates.

## 1.6.190 — Classify the Guest saved recording reference

- Report the shape of an exact-camera push reference and whether the notification hub, notification channel and recording-path channel match the verified Guest scope.
- Keep the diagnostic passive and bounded. Report only fixed categories without retaining locators or fetching media.

## 1.6.189 — Complete Security registration for the Guest notification probe

- Register the isolated Guest listener with Mega and Security before declaring it ready.
- Keep the observation passive and bounded. Report connection and notification flags, vendor storage type, and the classification of the supplied recording reference.
- Preserve omitted fields in the isolated probe and keep normal notification processing unchanged.

## 1.6.188 — Test the discovered S380 in the regional Guest probe

- Add the verified S380 parent to `station_sns` for the one-shot regional Guest request. Refuse the probe when discovery cannot verify a unique parent. Keep the other request fields and ordinary polling as before.

## 1.6.187 — Test an explicit Home selector in the regional Guest probe

- Include `house_id: HOUSEID_ALL_DEVICE` in the one-shot regional request. The camera filter, other payload fields, and ordinary history requests stay the same.

## 1.6.186 — Explain Guest saved-event request rejections

- Report explicitly named Guest saved-event fields and fixed invalid-input categories, without copying any vendor text.
- Add an opt-in check that sends one regional Guest history request with a restored session and logs metadata only.

## 1.6.185 — Send the classic Guest cloud check as a signed request

- Send the classic Guest history request through the same signed, encrypted security-gateway transport as the native cipher read, using the existing Guest session and decrypting the response with the gateway identity.
- Allow one catalog POST and disable redirects on both steps. Report which stage ran, the HTTP status when available, and whether the gateway returned readable event rows.

## 1.6.184 — Improve classic Guest cloud check diagnostics

- Add selected Mega app headers to the classic request and retain the HTTP status when the response is non-JSON.
- Log the bounded event count and whether a decoded array was present to distinguish empty and other-camera results.

## 1.6.183 — Check classic Guest cloud video history

- Add an opt-in, one-shot cloud metadata query for the one discovered Guest camera using a restored Guest session.
- Report the HTTP and vendor result and bounded exact-camera counts without exposing event rows or contacting a camera or HomeBase.

## 1.6.182 — Scope native playback to one saved HomeBase Pro recording

- Allow a short-lived probe bound to one camera and a finalized disk recording's exact archived interval or locator.
- Resolve interval targets from an authenticated catalog and keep the complete-recording validation requirement.

## 1.6.181 — Trace HomeBase Pro saved playback frame loss

- Count packets entering the recording receiver, playback frames emitted or rejected by its parser, and frames pending at completion.
- Distinguish the worker's transport and validation deadlines while keeping playback admission and complete-clip validation unchanged.

## 1.6.180 — Record HomeBase Pro saved playback failure stages

- Log saved recording dispatch and fixed failure stages across the HomeBase Pro worker and response checks. Include only allowlisted numeric worker diagnostics.
- Keep recording admission, transport, validation and camera behavior unchanged.

## 1.6.179 — Check a saved recording minute with an existing Guest login

- Add a one-shot S380 date catalog test using an existing Guest cloud session and an independent HomeBase connection. The request is limited to the verified Guest cameras belonging to the same station.
- Require the exact station, camera scope and transaction in the reply. Report only whether the requested minute has a matching stored clip and thumbnail. The diagnostic does not start live media or wake a camera.

## 1.6.178 — Bound an extended Guest notification observation

- Allow one passive Guest notification observation of 10–960 minutes, with the existing ten-minute default and registration deadline.
- Log successful registration and counts for the designated camera and exact saved scope. Report only presence of matching recording metadata, with no camera, hub or media request.

## 1.6.177 — Authenticate the Guest notification connection

- Send the Google push server name during TLS negotiation and send the isolated Guest login only after successful certificate verification.
- Distinguish push setup, the push protocol login, and the Eufy registration request in the existing bounded observation summary.

## 1.6.176 — Observe saved recording metadata under the isolated Guest account

- Add a default-off, ten-minute Guest push check after authenticated inventory confirms the exact S380 parent, camera and channel. Report only whether a fresh local recording notification includes a matching file path and thumbnail URL.
- Retire the prior direct S380 catalog diagnostic from startup. The passive check opens no station session and issues no camera or media command.

## 1.6.175 — Address the Guest S380 catalog query to the station channel

- Send the authenticated, camera-filtered catalog query on S380 channel 255 in both the frame and its envelope. Keep the Guest identity and exact camera scope. Report the matching command result or connection close reason without disclosing catalog rows.

## 1.6.174 — Resolve the gateway cipher using the Guest station's descriptor

- Use the cipher selector returned by Eufy for the exact Guest station and request that station's cipher under the existing Guest token. Keep the catalog command bound to the Guest identity. Report whether the cipher request was rejected, empty, or returned a matching cipher.

## 1.6.173 — Give Guest peer discovery and authentication separate deadlines

- Let the Guest S380 probe use the transport's full 45-second peer lookup before starting the gateway authentication deadline. Report the cloud route count, relay progress and gateway result without exposing connection details.

## 1.6.172 — Check Guest S380 catalog access

- Check one matching Guest parent per bridge process. Request the station connection key with the isolated Guest session, then run a camera-filtered catalog read only on an authenticated session with verified station membership.
- Report the first blocked stage or a finalized matching recording. The probe does not request footage or open live video.

## 1.6.171 — Check the existing Guest inventory for the S380 parent

- Match the reported parent against the Home and device-relation responses already fetched by the isolated Guest account. Report the station type and whether routing fields and a camera channel are present, without exposing their values or opening a station connection.

## 1.6.170 — Check S380 archive descriptors with the Guest login

- Check whether the existing Guest account returns the reported S380 parent and the camera's channel in the device details response. Report the result without logging device identifiers or opening a station connection.

## 1.6.169 — Check the companion Guest inventory array

- Match parent metadata from the app’s secondary house inventory array to the already verified Guest camera. Record only aggregate match counts and parent status.

## 1.6.168 — Check the app’s Guest inventory parent field

- Include the app inventory's parent field in the existing Guest diagnostic. Report conflicting parent fields without changing permissions or opening connections.

## 1.6.167 — Report Guest archive parent metadata

- Classify parent station metadata already returned for the isolated Guest camera. Leave the camera projection and its saved-media permissions unchanged.

## Companion 9.6.92 — Recover stills after a camera reconnects

- Clear a failed attempt cooldown when a camera explicitly disconnects or leaves inventory. Recheck inventory and connectivity immediately before every automatic capture.
- Reserve a retry for a dated stale still when the same batch has multiple cameras with no usable image.

## 1.6.166 — Capture native C31 stills

- Use the existing native one-frame path for T817L cameras on opted-in HomeBase Pro stations. Leave the compatibility path available when the native option or camera identity is unavailable.

## Companion 9.6.91 — Refresh high-resolution TV stills automatically

- Give one small, dated event cover a turn in each three-camera batch when eligible.
- Begin refreshing decoded stills at 12 hours, six hours before the TV quality cache expires.

## 1.6.165 — Use the Security event-list request settings for Guest cameras

- Send the Security category and the app's initial cursor and storage-selector values.
- Keep the query scoped to the one shared camera with no station targets.

## 1.6.164 — Capture native HD stills from Main Parking and Kitchen

- Use the model-specific native HomeBase Pro video request for one-frame T8160 and T8410 snapshots when native media is enabled. Confirm decoded resolution and release the owned session after one frame.
- Keep the existing still path for other models and preserve the last verified image on a failed capture.

## 1.6.163 — Use the app's Guest saved-event index

- Query the regional event service with the isolated Guest session and one exact shared camera.
- Parse the app's event_infos response and keep saved-media lookup separate from live controls.

## Companion 9.6.90 — Capture clearer stills for small motion covers

- Give a small landscape motion thumbnail a chance to be replaced by a decoded camera frame in a spare scheduled capture slot.
- Keep the existing capture ceiling and viewer ownership checks, with one quality upgrade per batch and a separate per-camera interval.

## 1.6.162 — Scope Guest saved events to the shared Home

- Pass the discovered Home selector and exact Guest camera to the saved-event index.
- Accept canonical numeric wire encodings and expose only aggregate response and eligibility counts.

## 1.6.161 / Companion 9.6.89 — Show saved stills from the Guest profile

- Read saved-event metadata through the existing Guest profile and fetch the newest eligible, provider-dated still.
- Expose an image entity without adding camera controls or starting a device session.
- Report only the kind of saved clip locator available for the latest matching event.

## 1.6.160 — Verify the C31 control channel before steering

- Wait for HomeBase to respond on the control channel before sending an opted-in C31 movement. Retire a closed or unconfirmed control channel without replaying the move.
- Record fixed control milestones while leaving the separate live video stream active.

## 1.6.159 — Keep steering-enabled C31 video startup open for its first keyframe

- After a matching zero start reply, give a steering-enabled C31 up to five seconds to deliver its first validated video keyframe. A zero reply still does not confirm a start.
- Retain the current call and cancel the wait immediately when the viewer closes. Ordinary live video, steering commands and clip playback retain their existing handling.

## 1.6.157 — Discover one camera through a separate Guest account

- Add an optional, isolated Eufy login for a camera already shared as Guest. The primary bridge account and its sessions stay in place.
- Require an explicit Guest role and a unique matching camera name. This profile exposes read-only camera inventory and signed cloud still metadata.

## Companion 9.6.88 — Scope owned preview admission to its HomeBase

- Allow an authorized C31 preview to start while a verified scheduled still runs on a different hub.
- Keep same-hub and unknown ownership guarded. Log which local admission stage timed out without device or request identifiers.

## 1.6.156 / Companion 9.6.87 — Align saved Web playback deadlines

- Allow longer stored clips to complete after an authorized setup retry. Switch the helper's own deadline to validation only once transport has closed and media is complete.
- Align the parent and companion deadlines with both stages and preserve the existing recording validation rules.

## Companion 9.6.86 — Encode owned C31 previews directly

- Feed the authorized C31 preview into one local JPEG encoder, with bounded input and cleanup on owner stop or disconnect.
- Retain the existing preview stream format and ordinary go2rtc routes.

## 1.6.155 / Companion 9.6.85 — Give completed saved clips a separate validation budget

- Keep the existing transport deadline. Start one bounded full-decode deadline only after all recording evidence has been collected and the owned RTC session has closed.
- Align the Home Assistant response deadline with the two stages. Clip completeness and decoder requirements are unchanged.

## 1.6.154 — Recover a stalled HomeBase Pro saved playback handshake

- Reuse the gathered DTLS 1.2 retry when ICE connected and client-side DTLS remained in progress through the startup deadline.
- Keep fingerprint checks and require the original attempt to end before any saved playback command was sent.

## 1.6.153 — Accept variable frame spacing in a fully decoded saved clip

- Permit a bounded timestamp gap in the small catalog frame-count exception, while still requiring near-full duration and successful decode of every received frame.

## 1.6.152 / Companion 9.6.84 — Acknowledge queued C31 live requests promptly

- Acknowledge an owned HomeBase Pro preview before the active index finishes, then wait for a correlated first-frame or failure event.
- Cancel that reservation on stop, disconnect, or a bounded deadline without interrupting the active index.

## 1.6.151 — Validate stored clips with small catalog frame overcounts

- Use bounded timing and a complete decode when a finalized clip delivers up to two fewer frames than the catalog reports.
- Retain the existing requirements for other clips and log the measured completion evidence.

## 1.6.150 — Hand a completed HomeBase Pro index slot to a waiting C31 viewer

- Keep a bounded owner-scoped live reservation while the active index finishes. Release it on close, stop, or timeout.
- Leave the active index untouched and prevent later work from taking the reserved slot before dispatch.

## 1.6.149 — Include read-only guest cameras from the Eufy web inventory

- Try the official web device-list route using the existing Eufy session on its current API host. Accept only explicit guest rows and keep them read-only.
- Refused reads do not trigger reauthentication or alter existing inventory.

## 1.6.148 — Retry HomeBase Pro saved playback with DTLS 1.2 after a decode alert

- Limit the existing recording retry to DTLS 1.2 when a HomeBase sends a fatal decode alert to the local DTLS client before playback dispatch.
- Keep default negotiation for other calls and preserve fingerprint and recording validation.

## 1.6.147 — Recover a stalled saved-playback DTLS handshake

- Use the gathered-answer retry when ICE is connected and DTLS is still pending at the existing startup deadline.
- Keep aggregate Shared Devices discovery counts visible through log redaction.

## 1.6.146 — Recover HomeBase Pro saved playback after a DTLS failure

- After ICE connects and DTLS fails before playback dispatch, retry once with a fully gathered answer on the existing signalling route.
- Preserve fingerprint and complete-media validation. Retire correlated closed calls promptly and report sanitized DTLS roles and fatal alerts.

## 1.6.145 — Discover account-level Eufy camera shares

- Include explicitly guest-shared camera records returned by the authenticated device relation list. Preserve existing devices and keep guest discovery read-only.
- Report aggregate discovery results without identifiers or credentials.

## 1.6.144 / Companion 9.6.81 — Bound C31 live startup waits

- Limit admission waits for C31 cameras attached to HomeBase Pro, without starting or stopping a camera when admission times out.
- Retire failed native sessions promptly and retain sanitized diagnostics on successful sessions.

## 1.6.143 — HomeBase Pro saved playback candidate handling

- Preserve validated peer ICE candidates on the saved-playback fallback while keeping local transport TURN-only.
- Report sanitized inline and trickled candidate counts and peer hangup for each playback route.

## 1.6.142 — Discover guest cameras in shared Eufy Homes

Query each discovered Home with the existing signed-in account. Add current-only guest cameras as read-only entries and scope exact saved-event reads to the discovered Home. Preserve existing camera records and credentials.

## Companion 9.6.80 — Clear and verify the C31 diagnostic

Clearing the camera option disables the diagnostic. After closing its own live session, the diagnostic gives the bridge a short bounded window to finish retiring the worker before checking that the camera is idle.

## 1.6.141 — Send the saved-playback answer before candidate gathering completes

Use the browser portal's SDP answer order for HomeBase Pro recordings. Send the generated answer while ICE gathers and send local candidates separately. Acknowledge the accepted call once.

## 1.6.140 / Companion 9.6.79 — Owner-scoped C31 live diagnostics

An administrator can run one opt-in live diagnostic for a configured C31 over the existing private bridge. The probe refuses an active viewer, counts video packets without saving frames, stops only its own view, and checks camera state after closing.

## 1.6.139 — Use relay-only ICE on the saved-playback retry

Retain the candidates embedded in compact saved-playback offers. Use only the authorized TURN relay on the alternate WebRTC attempt for a stored HomeBase Pro recording. Keep the first attempt and all recording validation and live-camera behavior unchanged.

## 1.6.138 — Use the C31 camera member in its native live command

Use the camera member for the PM start and stop payloads while authenticating the HomeBase session with the existing account. Include only bounded numeric start-result diagnostics and whether the camera member was present.

## 1.6.137 — Hand off the HomeBase Pro read slot to C31 previews

Allow one C31 preview to wait up to twelve seconds for an active HomeBase event-index read to release its slot. Keep the stored-image wait at five seconds and preserve existing handling for all other operations. Log redacted worker start, first frame and early closure stages.

## 1.6.136 — Bounded recovery for late saved-playback handshakes

Give an established ICE connection up to eight additional seconds to complete DTLS and open the command channel. Preserve the first attempt's connection status when the alternate call fails, without logging session credentials or changing recording validation.

## 1.6.135 — Restore saved-playback result and diagnostics

Collect transport state while the WebRTC peer is in scope. Decoder validation logs its own result independently.

## 1.6.134 — Use the HomeBase-nominated C31 live path

For a C31 preview with a controlling HomeBase, wait for authenticated ICE nomination before sending its live media command. Distinguish a matching accepted start reply from a refusal. Other native RTC routes and camera controls retain their prior behavior.

## 1.6.133 — Preserve HomeBase Pro saved-playback DTLS roles

Honor the explicit DTLS role in full saved-recording offers and send the actual local role in compact answers. Report DTLS, certificate verification failure, and SCTP separately using sanitized counters. Fingerprint verification, recording validation, and live preview behavior are unchanged.

## 1.6.132 — HomeBase Pro saved-playback ICE handling

Keep receiving authenticated remote ICE candidates while the saved-playback answer gathers local TURN candidates. Report ICE connectivity separately from overall WebRTC peer connectivity. Camera live previews and recording validation retain their existing behavior.

## 1.6.131 — Native C31 media startup diagnostics

Report the chosen direct or relay ICE pair, distinguish a matching PM start reply from unrelated control traffic, and count video RTP and channel or authentication rejections before decoding. Camera settings and command handling remain unchanged.

## 1.6.130 — Preserve HomeBase Pro WebRTC relay negotiation

Use a validated TURN grant arriving at either call stage and preserve a candidate bundled with an SDP offer. Deduplicate bounded remote candidates and report accepted or malformed candidate counts during saved playback. Full recording validation remains required.

## 1.6.129 — C31 preview admission behind a stored image read

Allow one requested C31 preview to wait up to five seconds for a HomeBase Pro stored-image read to finish. A canceled or disconnected viewer does not start a deferred preview. Other station operations retain their existing busy behavior, and camera steering remains disabled by default.

## 1.6.128 — Wait for native saved-playback control readiness

Send the one stored playback request after a verified HomeBase KCP application message arrives. ICE alone no longer releases a saved-playback request. Report whether the peer responded, while retaining the existing playback validation and other native RTC behavior. Companion 9.6.78 remains compatible.

## 1.6.127 — Alternate native saved-media link diagnostics

Classify alternate native RTC traffic by link type and count bounded playback headers and larger messages during saved playback. No alternate data is forwarded to the recording decoder, and full recording validation remains required. Companion 9.6.78 remains compatible.

## 1.6.126 — Native saved-playback counter reporting

Preserve the native HomeBase Pro recording link, notification and forwardable-frame counters in sanitized bridge errors. A session that reaches the recording worker now reports measured zeroes explicitly. Saved-playback command handling and validation remain unchanged. Companion 9.6.78 remains compatible.

## 1.6.125 — S380 saved recordings on hard drives

Allow a saved S380 recording to use an exact catalog path on either confirmed hard-drive volume. Continue to validate the camera channel, month, and matching recording timestamp before issuing the stored download. Companion 9.6.78 remains compatible.

## 1.6.124 — S380 saved history with optional crop timestamps

Keep S380 recording history when a crop row omits its event time or start time. Missing or invalid crop timestamps are returned as null, and the saved recording keeps the timestamps from the history row. Companion 9.6.78 remains compatible.

## 1.6.123 — Saved HomeBase media diagnostics

Count native Pro playback messages at the RTC link and frame stages after a saved recording is requested. Report whether an S380 history reply arrived with the expected table and transaction. The diagnostics contain counts and flags only. Playback validation, camera operations and configuration defaults are unchanged. Companion 9.6.78 remains compatible.

## 1.6.122 — Opt-in native saved playback and exact-day S380 reads

Add an experimental Pro saved-recording transport over native PRIV1. Only the selected recording's start and stop are allowed, and a completed recording must still pass the existing full video validation. The bridge option `pro_native_recording` defaults off.

Companion 9.6.78 adds `recording_date` to the administrator-only `homebase_tables` service. A date requires one configured S380 station serial and queries only that HomeBase for its local calendar day, without exposing the loopback command socket.

## 1.6.121 — Saved HomeBase transport recovery

Retry a HomeBase Pro recording connection once using alternate signalling and TCP relay when the original call ends before playback is dispatched. Include bounded connection-stage diagnostics and continue to require a complete validated recording.

For S380, try a separate hub history table request when the ordinary index stays silent. Match the alternate response to its transaction, route station-channel database replies and report an unanswered or malformed index as unavailable. Companion 9.6.77 supports the result via the existing HomeBase API.

## 1.6.120 — C31 observed steering session

Keep the opt-in C31 steering live session open long enough for a motion, visual settlement, and one checked return. Standard native live and saved-recording deadlines keep their existing limits. Steering remains disabled by default.

## 1.6.119 — Native C31 steering trial reliability

Share one authenticated command counter across the same station's native live view and steering connection. Align the opt-in steering time limits with the full connection and reply budget. Log which type of activity holds a busy Pro when it refuses a live request. Steering remains disabled by default pending verification.

## 1.6.118 — HomeBase saved recordings

Give complete HomeBase Pro recordings more time for full software decoding, with bounded decoder threading and a separate timeout diagnostic. Keep packet, frame count and dimensions validation before playback.

Request the S380 saved history page on the station channel with the app's newest-page cursor. Companion 9.6.77 gives that hub a longer response window, keeps records scoped to the requested cameras, and reports a rejected index separately from an empty page.

## 1.6.117 — Optional native C31 pan and tilt trial

Add a default-off, one-step native direction control trial for a T817L already delivering live video on its HomeBase Pro. Use the camera channel over the native control connection and await its acknowledgement. Whole sweeps and automatic retries are excluded.

## 1.6.116 — Native C31 readiness handoff

Deliver the native media connection-ready event independently from diagnostic filtering, so Home Assistant can consume received video units. Include bounded decoder counts in failure diagnostics.

## 1.6.115 — Optional native RTC live video for Wired Cam C31

Add a default-off native PrivMedia path for explicit T817L live requests on HomeBase Pro, using the matching app profile and existing authenticated native identity. Report video after decoding a frame. Native evidence remains read-only.

## 1.6.114 — HomeBase Pro TCP relay retry for Wired Cam C31

Use TCP for the one permitted C31 connection retry after a relay grant. aiortc selects just the first TURN URL, so listing a TCP URL after UDP did not exercise TCP. Other cameras and recording queries retain their configured transport.

## 1.6.113 — Wired Cam C31 live video on HomeBase Pro

Accept both Pro RTC signalling envelopes. For the T817L, retry the alternate call exchange once if the RTC command channel does not open after a relay grant. Explicit C31 live viewing uses the Pro RTC video slot and opens only after a validated decoded frame.

## 1.6.112 — HomeBase Pro snapshot diagnostics

Expose redacted connection, command and media counters when a Pro RTC snapshot fails, including during timeout cleanup.

## 1.6.111 — standalone recording connection diagnostics

- Give the opted-in E30 reader the bridge's known private LAN address when available. Report the failed phase without logging peer addresses, keys, or storage paths.

## 1.6.110 — standalone E30 saved-recording trial

- Use the upstream authenticated recording session for one explicitly configured standalone T8171 camera. Read the requested calendar day and admit playback only for a recording from that camera's validated index.
- Reuse the bridge account and exclusive recording reservation. Feed verified video to the existing evidence stream without opening a live view. This trial leaves other camera routes unchanged.

## 1.6.109 — standalone recording-index cursor

- Use the app-compatible zero recording cursor only for standalone T8171/T817L reads filtered to the camera's own serial. Preserve HomeBase and other camera queries.
- Corroborated against the MIT-licensed mscodemonkey/eufy-mega-security standalone recording reader; no camera control settings or live streams change.

## 1.6.108 — complete longer saved-clip validation

- Allow up to 45 seconds for bounded single-thread software decoding. A 55-second recording decoded 757 valid frames before the former 30-second budget expired.
- Include retained and received frame counts in decode diagnostics, without logging media or identifiers. Keep all completeness and transfer limits.

## 1.6.107 — allow complete CPU video validation

- Allow up to 30 seconds for single-thread whole-recording decoding. Main Parking decoded 390 valid frames before the former 12-second limit expired.
- Keep frame-count, byte, resolution, chronology and decoded-completeness checks; failed or partial clips remain unavailable.

## 1.6.106 — app frame-progress completion and packet decoding

- Use the app's frame-count completion fallback instead of treating the event start/end window as exact video duration. Still require full decode and bounded, chronological media timestamps.
- Preserve the app's original video packet boundaries during whole-recording decode validation and flush delayed decoder frames.
- Report bounded numeric decode, parameter-set and timestamp-origin diagnostics without logging media, identifiers or credentials.
- Keep incomplete recordings unavailable; no live video or camera settings are changed.

## 1.6.105 — retained-bound playback completion and recovery

- Use retained event duration and distinct frame counts when the Pro omits a finish notification, and require full bounded decoding before returning video.
- Companion 9.6.75 shares simultaneous reads of one event and remuxes HEVC with hvc1/fast-start metadata and a bounded process lifetime.
- Bound a recording’s command-channel startup to 25 seconds and retry one closed, unsent connection after owned cleanup; never retry sent, refused or partially received playback.
- Follow the app’s playback receiver for both 1300 and 1302 video packets, preserving the first decoder/key frame instead of treating it as a thumbnail.
- Continue rejecting image bytes without a valid bounded media header and refusing live-link packets as saved video.

## 1.6.104 — native playback completion

- Match the app’s 1303 playback-finished marker and its owned playback flag; 1304 is reserved for the separate file-download flow.
- Keep the media header’s frame rate, with a rounded timestamp-based fallback, to avoid stretching clips by truncating clock jitter.
- Preserve the complete-transfer requirement instead of returning a truncated clip after an idle timeout.

## 1.6.103 — native stored-playback envelope and diagnostics

- Use the native 1700 commandType/data envelope and matching acknowledgement for record-ID playback.
- Preserve numeric refusal, connection and media-format diagnostics for explicit Pro saved-clip tests. Private worker output and recording identifiers remain excluded.
- Count stored media on its download/playback links separately from accepted video packets.

## 1.6.102 — native playback session routing

- Match the current iOS app’s distinct start playback flag and stop envelope on an owned recording connection.
- Saved video remains experimental and unadvertised pending device verification.

## 1.6.101 — guarded Pro recording playback

- Add an explicit, bounded Pro record-ID playback path derived from the installed 6.1.51 app's command 6001. Stills and ordinary evidence reads keep their existing paths. Video availability is not advertised until field verification.
- Subscribe to stored-download events before command dispatch; clear failed admission and avoid re-admitting a transfer that already finished.
- Preserve the Pro's single operation lane, refuse malformed recording identifiers and unknown/encrypted media layouts, and stop only positively admitted owned playback.

## 1.6.100 / Companion 9.6.72

- Supply the read-only metadata for the motion/person/name transient states that every Camera instance already owns. Generic catalogs no longer throw InvalidPropertyError or skip native detection callbacks for these fields. Existing model metadata and hardware controls stay authoritative.
- Return explicit station_busy for refused concurrent Pro recording/image/still requests. The HA diagnostics and panel distinguish a busy read from a failed connection and retain the previous roster and read time.
- Return actionable authenticated media HTTP responses for bridge-busy, disconnected and unsupported-command outcomes instead of unhandled server errors. Unknown failures and real connection timeouts remain visible.

## Companion 9.6.71

- Reap receive/event workers and close owned sockets before reconnecting. Late callbacks from a prior connection cannot clear the replacement connection; failed setup also cleans up its tasks.
- Serialize Pro stored-image downloads with recording reads and still capture. Coalesce repeat downloads of the same event/path in a 60-second cache capped at eight entries/8 MiB; keep original capture times unchanged.
- Let Pro stored-image requests use the helper's full bounded response budget instead of timing out early. S380 image timing remains unchanged.
- Use the manifest's cloud-push classification instead of HA's deprecated configuration-flow constant. Bridge remains 1.6.99.

## Companion 9.6.70

- Request the required response when refreshing S380 storage from the Security panel. The bridge remains at 1.6.99.

## 1.6.99

- Propagate validated native/Web read outcomes, recovery usage, timing and AI-query status into the Home Assistant recording/roster interface. Pro diagnostic entities expose the last evidence route and successful read time without names, face IDs, credentials or network endpoints.
- Add best stored-image and protected AI-crop actions to recording rows, with connection/read status and retained-roster warnings after failures. Prevent duplicate storage refreshes while the interface receives state updates.
- Version panel assets from the installed manifest, so a new build cannot remain pinned to an old script URL.
- Preserve original crop positions past malformed source rows, and restrict authenticated stored-media requests to local evidence endpoints.

## 1.6.98

- Companion 9.6.68 preserves ordered video, stream lifecycle and evidence events instead of coalescing away keyframes. Replaceable property updates still coalesce; pending media is capped at 4 MiB and the total queue at 512 events.

- Use the native app's calendar-day combined history/AI query before whole-table reads. A Pro can expose its roster while returning an empty whole recording table; the independent AI query must still run.
- Preserve a single bounded whole-table fallback after an empty, refused or timed-out native calendar query. Web evidence behavior, read-only command guards and the shared worker deadline remain unchanged.

## 1.6.97

- Request a bounded 4 MiB native UDP receive buffer for Pro table bursts; a refused or clamped OS request remains nonfatal and observable.

- Reassemble split camera video using the wire-declared frame length, retaining the existing decoded-byte cap. Add per-stream numeric T8423 framing diagnostics for missing configuration/keyframes.

- Resolve native ICE role conflicts after authenticated STUN checks, including matching authenticated 487 responses. Forged, stale and unrelated replies cannot change roles or select peers.
- Retain numeric role and response-correlation diagnostics for native Pro connections that receive checks without completing setup. No companion restart is required beyond 9.6.67.

## 1.6.96

- Keep large native table replies alive through normal stdout backpressure, with a separate 24 MiB queued-output cap.

- Preserve a native PRIV1 relay offer arriving in the final call answer after a relay-free initial response.
- Report bounded ICE candidate/relay and table-correlation counters without private payloads. Worker errors retain only validated diagnostic enums and numeric counters.
- Companion 9.6.67 reports unsuccessful AIC reads as unavailable, preserving the last successful face roster instead of replacing it with an empty result.

## 1.6.95

- Preserve separate AVC/HEVC decoder configuration before the first keyframe, including T8423 streams whose keyframe flag is missing. Confirm real IDR NALs without changing device controls.
- Reuse the existing authenticated cloud app identifier for native RTC and isolate its signalling cache from earlier generated identifiers.
- Reassemble complete compressed native Pro replies before decoding; bound compressed input, output, window size and frame count. Accept compressed JSON/image notifications without losing their command identity.
- Add private-payload-free RTC handshake/KCP/acknowledgement counters, and allow a native-only connection test its actual relay setup window. Auto retains its short shared-budget fallback.
- Failed Pro evidence workers now emit an unavailable result promptly instead of leaving the caller waiting for another timeout.

## 1.6.94

- Load the native Python adapter from its exact shipped path, including isolated/safe-path interpreters. Missing native modules now fall back to Web in auto mode.
- Preserve the app's explicit station-channel JSON envelope for native read-only queries. Accept the inventory's alternate firmware field for authenticated GCM framing.
- Bound native inventory lookup to three seconds before falling back; retain the shared helper deadline and all owned-session cleanup.
- Add an isolated-Python loader regression and native-envelope tests. Web remains the default and handles all explicit still captures.

## 1.6.93

- Complete the PPCS relay list, hello, port, request and ready handshake; start after an accepted lookup instead of waiting through direct retries. Validate the selected relay and device identity, cancel losing timers, and keep one overall connection deadline.
- Add pinned app-native UDP RTC/ICE/KCP control for Pro face-roster, named-event and stored-image reads. The isolated worker uses the existing account, bounds requests and reassembly, and releases only its own sessions. The existing Web media path remains in use for explicit stills.
- Add `pro_rtc_transport` (`web`, `auto`, `native`). Web remains the compatibility default; auto has a bounded native-control attempt and Web fallback within the existing overall request deadline. Native enables explicit connection testing.
- Preserve all camera/privacy controls, snapshot caches, account boundaries and S380 storage entities; no automatic live views or hardware restarts.

## 1.6.92 — 2026-12-08

- Read official product descriptions using app-aligned request fields, bounded gzip decoding, timeout fallback and account-isolated last-good data. Report these separately from numeric parameter catalogs; retain compatibility coverage.
- Re-exchange rejected signed-request keys once for 403/463 responses, with fresh signatures and existing authentication-change guards.
- Correct S380 storage reads to the station channel, ignore refused reports, and expose validated read-only drive/recording capacity, used/free GiB and percentage in HA and Security. Unsupported Pro storage requests are excluded.
- Preserve snapshots, named recognition, camera power/privacy settings and manual live viewing. Full successor relay/native RTC migration is not included.

## 1.6.91

- Report P2P session endings as peer-closed, timed-out, local, idle-sleep or socket-closed; retain existing session and battery policies. Adapted from mega-yfue/eufy-sdk#736.
- Add a read-only, in-memory discovery endpoint for bounded HA inventory reconciliation, inspired by mega-yfue/ha-eufy-sdk-bridge#215. Discovery does not poll the cloud, wake cameras or start video.
- Reject the app-audited S120 (T81A0) speaker-volume and manual-brightness writes that cannot send the selected value; retain read access. Client 4.1.1-mega.61; companion 9.6.63.

## 1.6.90

- Accept opaque native Pro person-crop references, which may lack a normal photo extension. Retain path length, traversal, URL and control-character guards and strictly validate returned JPEG/PNG/WebP bytes before exposing any data.

## 1.6.89

- Retrieve exact stored HomeBase Pro event frames and person crops through the authenticated RTC 1308 image command, sharing the existing station busy guard and signed-session cleanup.
- Validate requested image paths and returned image bytes; never open live video or overwrite snapshot timestamps when reading event evidence.

## 1.6.88

- Decode bounded Pro stills in AVC/H.264 as well as HEVC, selecting only the advertised supported codec.
- Accept tall dual-camera geometry within the same total pixel budget.
- Log at most three numeric media-header profiles per owned capture to diagnose rejected firmware formats without retaining video or logging pixels.

## 1.6.87

- Add the Pro's full SDP call format and acknowledge accepted calls immediately.
- Configure the authenticated TURN relay grant before creating ICE transports.
- Match the offered application channel's MID/index while preserving signed hangup, fingerprint validation and existing worker budgets.
- Keep compact calls as the default; the connection format can be selected per installation.

## 1.6.86 — 2026-12-06

- Explicitly release this worker's signed RTC signalling session before socket
  closure, on success, timeout and cancellation, matching upstream SDK shutdown.
  Stop an owned live-still play slot before hangup; other sessions are untouched.
- Identify refused signalling authentication and the documented busy/timeout
  session statuses without logging account IDs, tokens, SDP or response bodies.

## 1.6.85 — 2026-12-06

- Read combined AI history one calendar day at a time as the documented app
  protocol requires: newest first, at most eight pages and twelve seconds total.
  Preserve completed pages on timeout; omit the hub's arming audit from camera
  recordings and keep the existing bounded result/media limits.
- Unwrap schema-21 event envelopes in bridge diagnostics so successful Pro
  reads no longer appear to time out in the dashboard.
- Keep unfamiliar `stranger_…` roster labels out of diagnostic familiar counts.

## 1.6.84 — 2026-12-06

- Retain exact recording/person associations from named Pro AIC event tables.
- If the optional event-person table is rejected or empty, try one read-only
  10011 combined AI/history page (100 rows, five-second response budget).
  Existing records, thumbnails and roster survive a rejection or timeout.
  Face-feature and re-identification libraries are excluded from this fallback.
- Companion 9.6.62 skips background still captures at a reported battery level
  of 10% or less, and resumes eligibility when reported power recovers.
- Treat Pro `stranger_…` placeholder labels as unfamiliar, not recognized names.

## 1.6.83 — 2026-12-06

- Retry the stored latest-event cover after a successful empty local/date history read, sharing the existing ten-minute station budget. Exclude unsupported, disconnected and Pro transports; failed replies do not trigger this fallback. Adapted from mega-yfue/ha-eufy-sdk-bridge#226.
- Preserve validated UTC capture metadata from a latest-info image row through the image download and HA cache. Wrapper dates, download times and unzoned dates cannot make an old image current.
- Client 4.1.1-mega.57; pair with Security 9.6.61. Existing single-client connection ownership and bounded direct H.264/H.265 still decoding remain in use.

## 1.6.82

- Forward Pro covers as canonical Base64 of the validated image bytes. Data-URI prefixes and firmware whitespace cannot corrupt the subsequent decoder.
- Keep an observable numeric accepted-cover count in privacy-filtered diagnostics. Client 4.1.1-mega.56; companion remains 9.6.57.

## 1.6.81

- Read the optional event-person table with a three-second deadline; only recording-keyed rows can link a roster name to an event. Unsupported reads preserve existing recordings.
- Read the Pro recording's explicit UTC capture timestamp when handing motion images to Security; do not infer a zone for display-time strings.
- Log bounded coverage counts for the Pro recording, AI, roster and thumbnail responses to distinguish missing source data from image delivery failures. Identities, paths and images remain private.
- Client 4.1.1-mega.55; companion remains 9.6.57.

## 1.6.80

- Carry provider capture times with Pro inline motion pictures, downloaded cloud covers and push-event images.
- Re-fetch a stable cover URL when its capture time advances instead of waiting for URL-only cache expiry.
- Client 4.1.1-mega.54; companion 9.6.57 accepts newer dated motion images while preserving protection against undated replays.

## 1.6.79

- Select `sn` for native RSA cipher lookup and `station_sn` for ECC; scope cached/coalesced reads to the key kind.
- Adapt the November 26 app bundle's standalone media frames for T8134, T8423, T8441 and T84A1, including their start/stop bodies and negotiated session-key handling. Other model/topology paths are retained.
- Security 9.6.51 can decode explicit T8170 HEVC stills directly from bounded copies of the existing media, with the previous relay/FFmpeg path as fallback. Viewing a dashboard never starts playback.
- Client 4.1.1-mega.53. Separate Baiamonte and Miami backups and field verification are required.

## 1.6.78

- Prefer the authenticated v3, station-scoped security cipher endpoint used by the current SDK, with its own regional gateway identity and bootstrap.
- Preserve compatibility reads for empty or failed native responses. Coalesce matching lookups, cache successful results within account/station scope, and bound native reads to 15 seconds.
- Isolate security identity recovery from the Mega login identity. Diagnostics report model/coverage counts only, never cipher IDs or key material.
- Client 4.1.1-mega.52; Security remains 9.6.50. No automatic playback or camera configuration changes.

## 1.6.77

- Keep locked dependency installation in host builds without repeating npm advisory requests there; explicit vulnerability audits remain required in CI.

- Give P2P video an absolute 20-second first-frame startup window, matching the SDK warm-up budget, then retain the existing five-second data-stall timeout.
- Partial traffic and command replies cannot extend startup indefinitely; recording-transfer timing is unchanged. S380 dedicated media admission uses the same 45-second total startup budget.
- Pair with Security 9.6.50, whose 45-second startup wait covers the bridge budget. Capture cleanup, cache preservation and manual-only playback remain unchanged.

## 1.6.76

- Keep standalone media start/stop on the app-derived level-1 key even after RSA negotiation supplies a separate key for ordinary control commands.
- Normalize legacy standalone starts on this negotiated path, preserving HomeBase-attached, GCM, cipher-0 and refusal routes.
- Verify packet encryption and matching stop keys in regression tests. No automatic live playback or camera resets.

## 1.6.75

- Use the app's full standalone-camera live-start fields and frame type 11 with encrypted level-1 sessions, matching the current upstream SDK wire contract.
- Convert legacy own-session start commands consistently without changing HomeBase-attached, clear or GCM media paths.
- Add packet decryption regression coverage. Existing capture limits and cleanup remain in force; no resets or automatic live playback are added.

# Changelog

## 1.6.74 — 2026-11-21

- Recognize Wired Cam C31 (T817L) for camera discovery and video without adding camera settings or controls.

## 1.6.73 — 2026-11-21

- Add an explicit, serialized Pro RTC live-still request from SDK #345, with HEVC decoding, bounded JPEG output and stop/DTLS cleanup. Stored-evidence maintenance remains non-live.
- Security 9.6.47 routes Pro-attached snapshot captures through RTC, reports the station model, and reports its current version correctly in diagnostics. Preserve cached images/times on failure.

## 1.6.72 — 2026-11-21

- Read the supported Pro history table once when an AIC query returns empty success. Preserve record dates and bound public history results to the requested window.

- Normalize older integer and 1350 own-camera start requests to the camera's negotiated GCM/cipher-0/refusal form, preserving its media key and matching stop route. Attached cameras and unknown negotiation retain their existing commands.
- Pair with Security 9.6.46: one rejected thumbnail candidate cannot abort the whole refresh batch; failed cameras keep their cache bytes and times.

## 1.6.71 — 2026-11-21

- Recover stale and undated snapshots through bounded, serialized station reads; manual refresh includes HomeBase Pro evidence.
- Reconnect silent push sockets and remove duplicate reconnect listeners.
- Negotiate authenticated version-8 session keys by header version; retain RSA compatibility and protect image/history replies with GCM authentication.
- Reopen a previously responsive station history session after three silent read windows, preserving live streams and recording transfers. No full-system restart loop.
- Cache native WebRTC dependencies separately so later camera updates can reuse them on ARM hosts.
- Security 9.6.45 reports images needing refresh and flags future timestamps. Cached images remain available after failed reads; live viewing stays manual.

## 1.6.70 — 2026-11-09

- Correct standalone image requests to camera channel 0 and port negotiated
  cipher-0 own-session stored-image/database reads and DATA replies;
  preserve encryption for other cameras, writes and established level-2 sessions.
- Keep HomeBase Pro off unsupported P2P warm-up/reconnect loops, fail pre-open
  portal hangups promptly, and report only fixed local state on session cleanup.
- Use the S380 native stored-recording command, validate camera/channel paths,
  retain plaintext H.264/H.265 recording chunks, and accept its finish channel.
- Serialize recording admission per HomeBase and release a failed/empty transfer
  without leaving a reserved download lane. Harden empty database table replies.
- Client 4.1.1-mega.45; companion remains 9.6.42. No automatic live viewing.

## 1.6.69 — 2026-11-06

- Give optional Pro thumbnail file reads a six-second phase budget and retain
  completed recording and roster data when file requests do not answer. Cancel
  pending file timers and release the session when that budget expires.

## 1.6.68 — 2026-11-06

- Request latest covers for cameras actually observed in the Pro's authenticated
  recording table, even when the older assignment inventory has not caught up.
  Retain the existing result, concurrency, image-size and total-time bounds.

## 1.6.67 — 2026-11-06

- Add default-off `pro_session_compatibility` for testing the previously working portal
  message envelope on Pro firmware that does not answer the newer SDK envelope. Mega
  authentication, WEB region discovery and graceful session cleanup are unchanged.

## 1.6.66 — 2026-11-06

- Bound the entire Pro helper operation, including discovery and setup, to 50 seconds so
  peer/SCTP cleanup completes before the bridge's hard deadline. Handle SIGTERM gracefully
  and release a framing subprocess whose startup fails.

## 1.6.65 — 2026-11-06

- Bundle Security 9.6.42: consume the Pro's bounded embedded thumbnails before network fallback,
  and prevent a newer same-camera event's image or identity from being assigned to an older recording.

## 1.6.64 — 2026-11-06

- Discover the Pro RTC service region with the portal WEB identity, separately from account country.
- Send S380 PTZ through the camera's active dedicated media session.
- Bundle Security 9.6.41 with administrator roster/recording tables, optional S380 person recovery,
  startup-safe evidence queries and honest snapshot/reachability metadata.

## 1.6.63 — 2026-11-04

- Accept Pro portal framing padding after the declared body, matching the successor SDK parser.
  Truncated bodies and oversized compressed replies are still rejected.
- Publish companion 9.6.40 with post-cleanup snapshot publication, verified durable commits,
  and explicit camera token rotation before a capture reports success.

## 1.6.62 — 2026-11-04

- Isolate S380/HB3 camera media from station control and sibling cameras; coalesce duplicate starts,
  retain original entity identities, route talkback through the correct camera session, and release
  sockets and timers on stop, failure, or shutdown.
- Retry stored-cover queries and stable cover URLs after temporary silence or download failure.
  Work stays staggered and never starts background camera video.
- Assemble current doorbell split video units within a bounded timestamp/size window, recognize
  RSA keyframe flags, and discard empty audio and truncated UDP/media headers.
- Decode compressed HomeBase Pro table/image replies with a decompression bound, match database
  replies by unique millisecond transactions, reject stale replies, and close evidence sessions
  promptly if their signalling connection ends.
- Publish vendored client 4.1.1-mega.43 and companion 9.6.39 with aligned Pro evidence waits;
  retain Schema-21 compatibility.

## 1.6.61 — 2026-11-01

- Publish Baiamonte Eufy Security 9.6.38 with restart-safe pre-inventory event replay.
- Retain fresh dated snapshot bytes, source and capture time when the bridge replays a different
  undated startup picture after either component restarts.

## 1.6.60 — 2026-11-01

- Backport the released SDK's cipher-0 own-session live-view protocol for current standalone cameras,
  including the T8171 used by Top Vineyard 360.
- Send only camera-negotiated cipher-0 starts and stops in the clear, with the app-compatible command
  counter and payload; all other cameras retain their existing encrypted path.
- Preserve explicit-only live video: the new path is used only for a requested live view or bounded
  snapshot capture and never starts a stream automatically.

## 1.6.59 — 2026-11-01

- Backport the current eufy SDK's authenticated P-256 media-key exchange for cameras attached to a
  HomeBase 3, while retaining the mature RSA and plaintext decoders for every other stream.
- Decode HomeBase keyframes with verified ECIES/HMAC and AES-256-GCM before accepting their video,
  fixing current app streams that cannot be opened by the legacy RSA-only path.
- Keep live video strictly explicit: this change improves user-requested snapshot/live captures but
  does not start cameras automatically.

## 1.6.58 — 2026-10-31

- Remove optional fifteen-year, per-camera archive backfills from the synchronous HomeBase Pro
  evidence refresh because affected firmware silently drops them and blocks all current results.
- Keep current 24-hour evidence, roster metadata, and bounded Pro thumbnails on the responsive path;
  older evidence remains available through authenticated evidence/search access.

## 1.6.57 — 2026-10-31

- Align the bridge dashboard's HomeBase Pro event wait with the helper's bounded 55/60-second
  lifecycle, eliminating false 40-second timeouts while retaining a hard upper limit.

## 1.6.56 — 2026-10-31

- Fetch HomeBase Pro evidence thumbnails in a bounded four-request window instead of serially.
- Skip an individual unresponsive thumbnail after three seconds so it cannot block roster,
  recognition, or the remaining camera evidence.

## 1.6.55 — 2026-10-31

- Keep HomeBase Pro evidence responsive when firmware silently ignores the optional
  `person_basic_info` roster table.
- Accept a late roster response without advancing or corrupting the event-query state machine.

## 1.6.54 — 2026-10-31

- Publish Baiamonte Eufy Security 9.6.37 and vendored client 4.1.1-mega.40.
- Backport the successor SDK's HomeBase face-roster technique to the Professional WebRTC evidence
  session, preserving current Schema-21 entities and the no-automatic-live-video policy.
- Normalize `person_basic_info` as a bounded AIC collection, resolve recognized people in Security,
  link exact-name matches to Home Assistant Person/user records, and report privacy-safe roster
  coverage in bridge diagnostics.

## 1.6.53 — 2026-10-31

- Publish Baiamonte Eufy Security 9.6.36 with bounded reuse of explicitly opened P2P streams across
  short phone, dashboard, and TV reconnects; live video remains opt-in and explicit Stop remains
  immediate.
- Refresh the Schema-21 server's locked `qs` runtime dependency to 6.17.1 and keep CI pinned to the
  exact audited production version.

## 1.6.52 — 2026-10-26

- Use the fast account event index for routine picture freshness while the HomeBase Pro AIC/local reconciliation continues in background.
- Download independent event thumbnails four at a time with an eight-second per-image bound so one expired URL cannot stall the estate camera wall.

## 1.6.51 — 2026-10-26

- Prevent overlapping manual, scheduled and startup snapshot refreshes from piling up behind sleeping HomeBases.
- Keep deep missing-camera recovery on the six-hour maintenance pass without running it immediately after every Home Assistant restart.

## 1.6.50 — 2026-10-26

- Keep routine cloud and HomeBase event-picture refreshes responsive by moving the slow one-year recovery for cameras with no image to the six-hour maintenance pass or an explicit service option.
- Add a `recover_missing` option to the snapshot refresh service without ever starting live video automatically.

## 1.6.49 — 2026-10-25

- Persist a privacy-safe Smart Display E10 OTA summary from the existing read-only firmware query,
  including version, package field names, filename, size, checksum, URL hostname and path presence.
- Keep device identifiers, tokens, query strings and raw package URLs out of status and logs; this
  diagnostic never downloads firmware or starts a device upgrade.

## 1.6.48 — 2026-10-25

- Recover a missing camera from its assigned HomeBase AIC/local database as well as cloud history, scoped by both immutable station and camera serials.
- Keep all recovery non-live and bounded to the one relevant HomeBase per camera.

## 1.6.47 — 2026-10-25

- Recover months-old official-app cover images for quiet cameras with a serial-scoped, twenty-result, one-year evidence window.
- Report failed evidence-thumbnail downloads separately from event matching so snapshot diagnostics are actionable.

## 1.6.46 — 2026-10-25

- Safely recognize cameras whose bridge `picture` property is empty or malformed while selecting serial-scoped snapshot recovery targets.

## 1.6.45 — 2026-10-25

- Recover quiet-camera snapshots with a serial-scoped 31-day account/HomeBase evidence lookup when the broad recent-event window has no verified pixels.
- Rate-limit targeted recovery and keep it entirely non-live so large camera accounts remain stable.

## 1.6.44 — 2026-10-25

- Recover an explicit snapshot request from a stale bridge-side PREPARING livestream by releasing
  the orphaned session and retrying once under the existing hard timeout.
- Reuse a genuinely active user-started stream for the requested still without opening a second
  P2P session or stopping a stream the snapshot action did not start.

## 1.6.43 — 2026-10-25

- Recover missing camera stills, including Cistern Internal, from authenticated saved-event
  thumbnails without starting live video. Recovery is serialized in four-camera batches and
  rotates across the inventory to avoid overloading Home Assistant or Eufy's account services.
- Skip newer event rows that contain no usable image and continue to the most recent retained
  thumbnail, rather than leaving the Home Assistant camera proxy empty.

## 1.6.42 — 2026-10-24

- Classify newly observed SoloCam E42/T8171 Mega field `60013` as a read-only camera
  configuration field. No speculative control or user-facing semantic name is assigned.

## 1.6.41 — 2026-10-24

- Update the locked Node and Python runtime dependencies to their current compatible patch releases,
  including `ip-address` 10.7.4 and Handlebars 4.7.10, clearing all current npm advisories.
- Redact credentials, account identifiers, signed URLs and addresses from bridge-owned error logs and
  dashboard error responses; malformed local WebSocket payloads are no longer echoed into logs.
- Make client builds fully locked and offline after dependency installation, restore working ESLint 9
  checks for both vendored modules, and enforce those checks in CI.
- Update the Home Assistant CI actions to their current Node 24 releases and ship Baiamonte Eufy
  Security 9.6.23 with the audited bridge/client cohort.
- Revalidate current successor-SDK discoveries against the connected fleet: T8134 remains fixed-lens,
  T8171 has no false spotlight, and T8442 retains its verified direct night-vision control.

## 1.6.40 — 2026-10-15

- Backport the successor SDK's measured 4 MiB UDP receive-buffer request to reduce dropped camera
  keyframe bursts and improve P2P live-view stability on small or busy Home Assistant hosts.
- Ship Baiamonte Eufy Security 9.6.22 with clean WebSocket recovery and native light entities while
  retaining compatibility switches for existing automations.
- Keep the Baiamonte bridge on its proven Mega/HomeBase Pro implementation because the new upstream
  successor still lacks equivalent HomeBase Pro P2P, HomeBase 3 recording and model coverage.

## 1.6.39 — 2026-10-07

- Classify all 36 remaining observed Mega datapoint occurrences by their evidenced product
  subsystem while keeping them read-only and distinct from verified semantic names.
- Cover repeated camera platform/configuration fields, the Solar Wall Light block, wired-camera
  field `7000`, Smart Display platform/firmware/configuration fields, and newer Mega capability
  fields `9207` and `9210`.

## 1.6.38 — 2026-10-07

- Recognize nested current-app cover, image and thumbnail fields when seeding saved-event snapshots
  for Solar Wall Light cameras; downloads remain serialized and never start a livestream.
- Ship companion 9.6.21 with frequent cloud evidence refresh, periodic HomeBase Pro reconciliation,
  seven-day quiet-camera coverage and serial/channel-first camera matching.
- Refresh locked transitive dependencies to resolve the current `http-cache-semantics` cache
  disclosure and `ip-address` network-classification advisories in the production runtime.

## 1.6.37 — 2026-09-24

- Promote C31 image tuning `9209` from unresolved to verified using its brightness, contrast,
  saturation, sharpness and chroma payload.
- Classify five additional model-scoped structures from value-free field evidence: C31 timed-mode,
  timeout and mode configuration, S100 wall-light time window, and PTZ return configuration.

## 1.6.36 — 2026-09-24

- Name the current-app Mega fields `6037` (indoor pan/cruise schedule) and `6082`
  (indoor spotlight brightness) across the camera models that report them.
- Add value-free object field/type fingerprints to unresolved Mega diagnostics so remaining IDs
  can be investigated without retaining parameter values, identifiers or nested content.

## 1.6.35 — 2026-09-23

- Update `qs` to 6.16.0 to resolve two moderate denial-of-service advisories.
- Make CI build the Schema-21 server against the vendored Baiamonte client and validate the
  current companion/runtime versions instead of obsolete release pins.

## 1.6.34 — 2026-09-23

- Ignore inline HomeBase Pro thumbnails for unsupported/unknown device classes instead of
  force-writing a nonexistent picture property; supported cameras continue to cache normally.
- Repair the full client test suite after the expanded Mega parameter dictionary.

## 1.6.33 — 2026-09-23

- Name and classify 22 additional current-app Mega parameters, including dual-camera PTZ/AI,
  privacy, pre-recording, Smart Display identity, HDR and network fields. All inventory-derived
  catalogs remain read-only and credential values remain private.
- Expose the HomeBase Professional's read-only local, date and count recording indexes and send
  those database requests on the T9000 station channel used by the current app.
- Retain thumbnails, authenticated account history and AIC evidence as independent fallbacks.

## 1.6.32 — 2026-09-16

- Await optional Pro and Solar evidence queries before sending HTTP headers, so
  a timeout returns a clean diagnostic error instead of stopping the dashboard.
- Restore the efficient 40-second evidence ceiling while durable snapshots and
  normal bridge controls continue independently.

## 1.6.31 — 2026-09-16

- Keep the diagnostic listener open through the Pro helper's existing
  60-second hard ceiling instead of discarding valid late AIC evidence at 40
  seconds. The query remains bounded and starts no livestream.

## 1.6.30 — 2026-09-16

- Keep the bounded HomeBase Professional query budget inside the executable
  helper so every add-on build contains the runtime dependency.

## 1.6.29 — 2026-09-16

- Bound HomeBase Professional historical snapshot backfill to two quiet cameras
  per evidence refresh and rotate the slice daily, keeping current AIC events
  within Home Assistant's timeout while retaining eventual old-still coverage.
- Keep the Pro refresh read-only and snapshot-only; it starts no camera stream.
- Give the SCTP helper self-test up to ten seconds on Home Assistant hardware so
  a slow first WebAssembly startup cannot fail an otherwise healthy update.

## 1.6.28 — 2026-09-03

- Search the authenticated history, video, and alarm record families for the newest valid S120
  thumbnail because migrated accounts can expose the app still through only one event family.

## 1.6.27 — 2026-09-03

- Seed snapshot-missing Solar Wall Light Cam entities from each camera's latest authenticated saved
  event thumbnail, using the existing serialized download, validation, and persistent cache path.
- Keep snapshot hydration read-only and explicitly free of livestream sessions.

## 1.6.26 — 2026-09-03

- Apply nested current-app cover discovery to the legacy-backed camera inventory used by existing
  Home Assistant entities, including JSON and Base64 parameter payloads.
- Prevent a diagnostic WebSocket timeout from terminating the read-only bridge dashboard process.

## 1.6.25 — 2026-09-03

- Hydrate Solar Wall Light Cam dashboard stills from each camera station's native latest-recording
  thumbnail command after startup; this is read-only and never starts a camera stream.
- Accept the full validated Base64 and URL-encoded character set used by current Pro sign tokens.

## 1.6.24 — 2026-09-03

- Recover current-app camera covers nested inside JSON or Base64 Mega device parameters, retaining
  strict path, size, and image validation before a still can enter the persistent snapshot cache.
- Accept both JSON-wrapped and validated plain-text HomeBase Professional WebRTC sign tokens so
  event thumbnails can hydrate camera snapshots without starting livestreams.

## 1.6.23 — 2026-09-03

- Merge current Eufy Mega app dashboard covers into existing camera records by stable camera serial,
  including snake-case and camel-case inventory fields after a camera moves between HomeBases.
- Preserve the existing serialized, authenticated snapshot download and durable cache path so camera
  cards gain app-style stills without opening livestream sessions.

## 1.6.22 — 2026-09-02

- Update the pinned, hash-verified Eufy WebRTC SCTP runtime to the current official 0.0.4 release
  after Eufy retired the former 0.0.2 download URLs.
- Preserve the read-only HomeBase Professional event path and its build-time runtime self-test.

## 1.6.21 — 2026-09-02

- Add a privacy-safe S380-to-HomeBase-Professional transition summary with per-base assigned-camera,
  snapshot, stream, evidence-index, and thumbnail coverage.
- Keep the retirement gate closed until the Professional base is present and the S380 has no assigned
  devices, while preserving camera entities by their camera serial identity across station moves.
- Surface stale station ownership as an aggregate warning without exposing station or device identifiers.

## 1.6.20 — 2026-08-31

- Preserve push events and snapshot evidence while quietly skipping legacy devices whose former station is no longer present in the current Eufy cloud inventory.
- Prevent an orphaned Eufy device from producing a repeated `StationNotFoundError` stack trace for every estate motion or vehicle notification.

## 1.6.19 — 2026-08-29

- Treat exhausted app-cover downloads as cached-image diagnostics instead of persistent bridge errors; the last verified camera image remains available.

## 1.6.18 — 2026-08-27

- Accept the current app's snake-case and camel-case local cover, cover, snapshot, image and thumbnail field families, including string timestamps.
- When a future Eufy response renames those fields again, record only safe aggregate field names so compatibility can be repaired without logging identifiers or media locations.

## 1.6.17 — 2026-08-27

- Query current Eufy app dashboard covers with the v6 house-inventory request shape before falling back to transitional page-based requests.
- Unwrap bounded nested current-app response envelopes so fresh full camera covers replace stale, compressed push-event thumbnails on Home Assistant camera cards.

## 1.6.16 — 2026-08-27

- Refresh stable Eufy app dashboard-cover URLs every 25 minutes because Eufy can replace the image bytes without changing the URL.
- Keep cover downloads serialized and cached, without automatically opening livestream or P2P sessions, so clearer camera cards do not add material Home Assistant or battery-camera load.

## 1.6.12 — 2026-08-26

- Correct the HomeBase Professional event path after canarying the current app flow: its
  `event.t9000.event_data` key is an edge data-center operation handled by the station, not a
  public Mega event REST route.
- Send command 10066 the app-exact 999-record payload (`or_and` plus the station identifier) and
  remove older speculative query fields that caused the Pro not to answer.
- Keep Mega authentication and inventory native while retrieving saved thumbnails and AI records
  from the owning Pro without starting camera livestreams.

## 1.6.11 — 2026-08-26

- Reproduce the current app's Mega `security.edge.event.t9000.event_data` request as the primary
  HomeBase Professional event source, including its descending 999-record window and `recordList`
  response spelling.
- Route Pro event records and picture metadata through the existing schema-21 AIC event so Security
  can cache latest covers for SoloCam E42 and doorbell models without opening live streams.
- Retain the local P2P AIC query only as a compatibility fallback when the Mega event service is
  unavailable.

## 1.6.10 — 2026-08-26

- Keep the ingress dashboard alive when a HomeBase Pro AIC evidence query times out or its WebSocket
  session closes, and return an identifier-free unavailable result instead of leaking an unhandled
  event-wait rejection.

## 1.6.9 — 2026-08-26

- Add a bounded, read-only HomeBase Professional AIC diagnostic action to the
  bridge dashboard API. It reports collection counts, field names/types, and
  serial/channel/media coverage only; record values, identifiers, paths, URLs,
  recognition data, and live video are excluded.

## 1.6.8 — 2026-08-26

- Correlate HomeBase Professional AIC events by camera serial or station channel,
  matching current firmware that omits a serial from some E42/T8173, dock-camera,
  and doorbell history rows.
- Accept current snake-case and camel-case AIC device, timestamp, thumbnail, cloud,
  crop, and recording fields. Channel resolution is exposed read-only to Security;
  it does not authorize controls or start live video.

## 1.6.7 — 2026-08-26

- Reproduce the current iPhone app's HomeBase Professional `AICEventData` database
  query, including its descending cursor payload and joined history, crop-picture,
  event, and evidence collections.
- Feed Pro `latest_updates`, `thumb_path`, and `snapshot_cloud` into the serialized
  snapshot cache and expose joined AI evidence through Baiamonte Security's protected
  evidence routes. Daily refresh remains non-live and queries only the cloud index plus
  AIC-capable stations; legacy S380 history remains an explicit serialized action.
- Audit current iPhone S380 and camera paths. Existing S380 storage, cross-camera
  tracking, tracking assistance, camera PTZ/presets, motion tracking, auto-cruise, and
  NAS controls remain covered. Newly observed camera snapshot-interval command 6453 is
  identified as research-only until its two payload keys are safely verified.

## 1.6.6 — 2026-08-26

- Enable the HomeBase Professional S1 read-only latest-record query identified in
  the current iPhone app as `GET_LATEST_RECORD_INFO`.
- Allow the Pro to return its selected thumbnail through the existing serialized
  HomeBase image downloader. Destructive database, reboot, and alarm commands stay disabled.

## 1.6.5 — 2026-08-26

- Follow the current eufy iPhone app's dashboard image model by reading its
  `v3/app/get_devs_list` cover metadata alongside the mature device inventory.
- Rank `local_cover`, remote `cover`, cached `image`, and device-thumbnail sources
  by their app timestamps, preferring the HomeBase copy when timestamps tie.
- Merge image metadata only: controls, P2P credentials, and device capabilities
  continue to come from the proven inventory, and snapshot retrieval stays serialized.

## 1.6.4 — 2026-08-26

- Normalize both legacy S380 and newer HomeBase Professional latest-event database
  envelopes, including nested/string payloads and current local/cloud thumbnail names.
- Feed each validated latest-event cover into the camera picture property and the
  persistent cache. Retrieval remains one image at a time and never opens livestreams.
- Ignore empty and video-only database records instead of treating them as snapshots,
  and log only aggregate cover counts for diagnostics.

## 1.6.3 — 2026-08-26

- Populate initial non-URL `cover_path` values through the owning HomeBase; the
  prior handler saw only later property changes and missed the official app's
  already-present startup cards.
- Delay cover retrieval ten seconds for station readiness and issue strictly one
  image request every 1.45 seconds. This path uses HomeBase thumbnail download,
  never livestream or FFmpeg.

## 1.6.2 — 2026-08-26

- Download authenticated `cover_path` dashboard thumbnails used by the official
  Eufy Security home screen and publish them as canonical camera pictures instead
  of ignoring valid cloud picture URLs.
- Bound dashboard-thumbnail startup work to two downloads at a time with a short
  inter-request gap, validate image type and size, and feed successful results
  into the existing persistent snapshot cache without exposing source URLs.

## 1.6.1 — 2026-08-25

- Hydrate HomeBase Professional modem firmware and privacy-sanitized SIM-slot status from the
  already observed native Mega parameter envelopes. Card/subscriber identifiers and APN/PIN
  material are discarded before the WebSocket model is built.
- Add Professional eMMC/HDD metadata support and correct station-command capability recognition
  in the evidence dashboard, including S380 local indexes and thumbnail transport.

## 1.6.0 — 2026-08-25

- Add explicit HomeBase evidence/video capability reporting to the ingress dashboard: account
  index authentication, local/date indexes, direct thumbnail retrieval, encrypted saved-clip
  transport, and live-view coverage.
- Keep the bridge dashboard privacy-safe and place actual video playback behind authenticated
  Home Assistant access; no record path, cipher, identity result or media URL is published by the
  diagnostics endpoint.

## 1.5.6 — 2026-08-25

- Remove the temporary one-shot Dock audit trigger and option after live validation, leaving the
  production dashboard and launcher free of test-only control paths.
- Retain idempotent livestream-stop handling for safe independent bridge and companion restarts.

## 1.5.5 — 2026-08-25

- Read the explicitly configured audit target directly in the launcher so optional-value
  normalization cannot suppress a valid device name.

## 1.5.4 — 2026-08-25

- Pass the explicit one-shot audit target from the Supervisor-aware launcher into the isolated
  dashboard process without exposing account settings or opening a network control endpoint.

## 1.5.3 — 2026-08-25

- Allow an explicitly configured one-shot control audit to run through Home Assistant app options
  when shared-folder namespaces are isolated, and emit only its privacy-safe result summary.

## 1.5.2 — 2026-08-25

- Retry a pending, explicit local control audit after bridge startup so a slow camera inventory
  cannot prevent the requested one-shot validation from running.

## 1.5.1 — 2026-08-25

- Make duplicate livestream-stop requests idempotent so device-page cleanup no longer produces
  false errors after a stream has already ended.
- Add an explicit, one-shot local device control audit for validating advertised writable
  properties and reversible camera commands without recording device values or identifiers.

## 1.5.0 — 2026-08-25

- Adds a privacy-safe stable device relationship key to camera, image, sensor, binary-sensor and control entities so downstream applications no longer depend on editable Home Assistant entity IDs.
- Marks whether a persistent Eufy event image is actually present, allowing cached push evidence to return after an integration or Home Assistant restart even when the image timestamp state is initially unknown.
- Removes the unused malformed device-tracker platform stub; the integration continues to expose only platforms with implemented entity semantics.

## 1.4.1 — 2026-08-25

- Redact Firebase installation identifiers and credential fields from push registration logs.

## 1.4.0 — 2026-08-25

- Query both the native `device_new_pn` product code and model alias when they differ, stopping as
  soon as Eufy returns a populated descriptor catalog.
- Report complete effective native read catalogs separately from Eufy-issued writable-mode
  descriptors, so an empty descriptor response no longer looks like missing inventory coverage.
- Add privacy-safe structured AI schema diagnostics containing only field names, collection sizes,
  and value types; recognition results and configuration values remain private.
- Retain P2P and compatibility inventory/property/command services only where Mega has not yet
  supplied a proven complete entity or writable descriptor.
- Exclude local dependencies, build products, coverage reports, and Python caches from the Docker
  build context, reducing it from hundreds of megabytes to about four.

## 1.3.1 — 2026-08-25

- Remove WebSocket peer addresses, ports, and client-supplied close reasons from server logs.

## 1.3.0 — 2026-08-25

- Bind the unauthenticated WebSocket command transport to loopback so it is available to Home
  Assistant and the dashboard but not exposed to arbitrary LAN clients.
- Update vulnerable production dependency chains for `ip-address` and `protobufjs`; both vendored
  packages now pass a zero-production-advisory audit.
- Repair the WebSocket package's TypeScript Jest configuration and restore all 221 server tests.
- Avoid a P2P energy-saving disconnect race when the remote endpoint disappears first, and
  downgrade harmless standalone-station device lookup noise.
- Publish privacy-safe AI property names in dashboard status for companion coverage auditing.
- Redact identifiers, network addresses, URLs, credentials, keys, payloads, and image buffers at
  the client logging boundary before they can reach add-on logs or WebSocket log subscribers.

## 1.2.6 — 2026-08-25

- Replace the ambiguous cloud-migration dump with explicit semantic and research coverage metrics,
  model-scoped catalog totals, unique-ID totals, and plain-language empty-catalog context.
- Promote structured device power-source mode to a verified read-only schema.
- Classify recurring camera, station, device-telemetry, HomeBase Pro, and wired-floodlight ID blocks
  by feature family while keeping their exact semantics unresolved and non-writable.

## 1.2.5 — 2026-08-25

- Correct the aggregate catalog counters so family-classified fields are reported separately and
  no longer inflate the genuinely unresolved total.

## 1.2.4 — 2026-08-25

- Name four directly evidenced HomeBase Pro Mega fields: LTE diagnostics, cellular modem firmware,
  and privacy-safe status envelopes for SIM slots 1 and 2. All remain read-only.
- Separate verified, family-classified, and unresolved observed IDs so recurring platform-reserved
  blocks are no longer presented as missing camera features or mistaken for writable controls.
- Add identifier-free value-shape profiling (empty, integer, version, JSON, or Base64 JSON) to make
  future schema correlation useful without publishing parameter values, SIM identifiers, or device
  identifiers.
- Update the ingress dashboard with expandable classified names, safe value shapes, and honest
  unresolved counts per model.

## 1.2.3 — 2026-08-25

- Resolve schema-21 device and station identifiers into live product records before building the
  dashboard, restoring accurate per-model totals and capabilities.
- Audit every connected camera's advertised commands and writable metadata, and show verified PTZ,
  presets, calibration, tracking, privacy-position, zoom, and writable AI controls in the UI.
- Correct dual-role products such as `T8423` to display as camera and station endpoints.
- Document the reversible Home Assistant Eufy Security 8.2.4 WebSocket recovery patch used for the
  Home Assistant 2026.8 initialization timeout.

## 1.2.2 — 2026-08-25

- Publish redacted per-model known and unknown native data-point ID lists without exposing values,
  serials, account data, broker details, or command credentials.
- Classify each dashboard schema row as a camera, HomeBase/station, smart display, or other device,
  and make its exact unmapped ID list expandable for ongoing schema research.

## 1.2.1 — 2026-08-25

- Add per-model observed Mega schema coverage to the ingress dashboard, including mapped and
  unmapped data-point counts, coverage bars, and explicit read-only access labels.
- Display an operator warning whenever observed catalogs replace empty server catalogs, making the
  command-safety boundary visible in the UI.
- Retitle the remaining legacy inventory path as compatibility coverage while continuing to report
  honestly when it is still active for controls not yet supplied by Mega.

## 1.2.0 — 2026-08-25

- Replace empty server catalogs with per-product observed catalogs synthesized from native house
  inventory; known IDs receive enum names and unknown IDs receive stable `param_<id>` labels.
- Force every synthesized point read-only and retain the distinction between server catalogs and
  observed schemas so inferred inventory can never authorize a command.
- Report observed product/data-point totals and per-model known/unknown coverage in Mega status and
  on the Baiamonte dashboard.

## 1.1.1 — 2026-08-25

- Compare every native Mega inventory parameter ID with the existing legacy enum catalogs and show
  mapped/unmapped coverage on the Baiamonte dashboard without exposing parameter values.

## 1.1.0 — 2026-08-25

- Match the current official Android app identity (`6.0.80_28612`) for Mega requests.
- Decode device descriptors and product data-point catalogs through the nested response envelopes
  used by current Mega modules, while retaining bounded, exact-key parsing.
- Add typed schemas for product catalogs, device relations, named device parameters, consent
  switches, and the native MQTT command envelope; no command is published by discovery.

## 1.0.2 — 2026-08-25

- Permit the Node runtime to read the ingress dashboard and write only the dedicated opt-in E10
  research directory under `/share` in the AppArmor profile.

## 1.0.1 — 2026-08-25

- Move the ingress dashboard to port 8097 to avoid a host-network collision found during the
  parallel Baiamonte/Miami rollout.

## 1.0.0 — 2026-08-25

- Establish the dedicated **Baiamonte eufy Bridge** product identity, add-on slug, repository URL,
  container labels, AppArmor profile, and Home Assistant panel title.
- Add an authenticated Home Assistant ingress dashboard with live device/station totals, per-model
  snapshot, livestream, AI metadata, writable-property, Mega-catalog, OTA, and migration status.
- Correct the decompiled OTA request schema to use `<model>_ota` and `eufy_home`, add the official
  single-device ROM query, and optionally download and verify an offered E10 package without
  invoking an upgrade.
- Preserve Mega authentication/push and P2P control while clearly reporting the legacy fallback
  that remains required until Eufy publishes non-empty product catalogs.

## 3.1.0-baiamonte.9 — 2026-08-25

- Recognize the connected HomeBase Professional S1 (`T9000`) as a station and expose verified
  guard, notification, alarm, time, volume, tracking, backup-battery, and redacted LTE properties.
- Keep unverified Pro reboot/alarm/database commands disabled while retaining verified writable
  parameter controls.
- Query richer Mega per-device capability descriptors and batch OTA metadata in bounded, read-only
  background discovery; identifiers, descriptor contents, versions, and download locations stay out
  of logs.
- Add official-app-derived API coverage for `get_devices_info` and `get_rom_versions` so E10 and
  HomeBase Pro firmware/capability research no longer depends on legacy inventory alone.

## 3.1.0-baiamonte.8 — 2026-08-25

- Include the native inventory `connected` diagnostic and its metadata in schema-21 WebSocket
  serialization so Home Assistant can create the E10 presence entity.

## 3.1.0-baiamonte.7 — 2026-08-25

- Allow read-only WebSocket property, metadata, and command-list queries for standalone native
  devices without resolving a P2P station; mutating and streaming commands still require one.

## 3.1.0-baiamonte.6 — 2026-08-25

- Encode the native inventory presence diagnostic in the client library's expected raw boolean
  format so Home Assistant receives a valid `connected` binary sensor.

## 3.1.0-baiamonte.5 — 2026-08-25

- Add a read-only `Present in Mega inventory` diagnostic for native-only devices so Home Assistant
  creates an E10 device-registry entry without advertising an unverified control.

## 3.1.0-baiamonte.4 — 2026-08-25

- Add the native-only Smart Display E10 (`T87A0`) to schema-21 inventory as a safe read-only
  generic device, using a non-camera internal type and no guessed properties or commands.
- Preserve native-only devices across periodic legacy inventory refreshes without replacing richer
  legacy records for devices visible on both backends.
- Read and cache the official product data-point catalog for every distinct native account model in
  a bounded background scan, combining house inventory with the official Mega device-relation
  inventory (`attribute: 7`); failures and empty catalogs do not affect startup or existing control.
- Redact product codes, identifiers, parameter values, broker data, and account data from catalog
  scan diagnostics.

## 3.1.0-baiamonte.3 — 2026-08-25

- Replace the legacy-shaped native inventory probe with the official Mega
  `house_id` / `categories` / `add_pns` request schema.
- Add a one-shot, identifier-free native inventory diagnostic while legacy inventory remains the
  production provider.
- Add redacted model/category/parameter aggregates and the official product data-point catalog
  request for command-schema research.
- Keep schema-21 entities and all device control on the proven legacy/P2P paths.

## 3.1.0-baiamonte.2 — 2026-08-24

- Ignore null picture values during initial device hydration instead of trying
  to cache them as snapshots.
- Skip RTSP URL synchronization for devices that do not expose the
  `rtspStreamUrl` property.

## 3.1.0-baiamonte.1 — 2026-08-24

- Give the fork a distinct Baiamonte add-on identity and slug.
- Add a machine-readable Mega/legacy/P2P capability map and startup policy log.
- Add a migration contract for replacing legacy capabilities one at a time.
- Add CI enforcement keeping the legacy cloud domain inside the legacy HTTP adapter.
- Validate and default malformed/empty numeric, boolean, and station-list options before generating
  runtime JSON, preventing the observed `jq --argjson` startup crash.

## 3.1.0-mega.1 — 2026-08-22

- Built the unmodified `eufy-security-ws` 3.1.0 tag with WebSocket schema 21.
- Vendored upstream `eufy-security-client` 4.1.1 as the identifiable local build
  `4.1.1-mega.1`.
- Added one-time Mega ECDH identity recovery for response codes 4404 and 4416.
- Persisted refreshed Mega identity data after successful FCM registration.
- Added bounded push-thumbnail retries for S3 visibility races.
- Added optional persistent last-event snapshot cache, enabled by default in this add-on.
- Redacted signed query parameters from final image-fetch errors.
- Updated packaging for Home Assistant's post-2026.04 local app build format.
# 1.6.15

- Validate the HomeBase Pro DTLS fingerprint directly from its raw DER certificate, tolerating firmware-added trailing data without weakening peer verification.

# 1.6.14

- Permit the immutable Pro event helper and its pinned Python/SCTP runtime to execute inside the add-on's restricted AppArmor child profile.

# 1.6.13

- Fetch HomeBase Pro latest-event thumbnails through the native Mega WebRTC AIC event flow without starting camera live streams.
- Resolve shared-member authentication separately from each station owner's command identity, preserving Miami/Baiamonte house isolation.
- Decode and persist inline Pro thumbnails so Security and the system camera entities use the same restart-safe snapshot cache.
- Query missing cameras individually after the initial daily event page, avoiding a full multi-thousand-event scan during normal refreshes.
