# Pro named-event recovery

The authenticated Pro RTC session reads the roster and AIC event records. Names
are resolved only through a positive person ID on an exact recording association;
a roster entry alone is never a sighting. Person and station scoping are retained.

Observed on Baiamonte on December 6, 2026: 10066 returned no usable AIC history,
whole-table history returned four recordings, and the separate `event_person_list`
read was rejected. The helper now retains `event_record_info` / `event_person_list`
associations in an AIC reply. If no associations were returned, bounded 10011
combined history/AI daily pages are attempted before the thumbnail phase. They share a twelve
second reply budget, with at most eight calendar-day pages of 100 rows each and preserves earlier results on failure.

The request uses documented wire fields, independently implemented in Python:
- https://github.com/mega-yfue/eufy-sdk/blob/main/src/transport/p2p/database-wire.ts
- https://github.com/keesmod/eufy-mega-client/blob/main/NOTICE.md#homebase-3-history-query
- https://github.com/alaraun/python-eufy-home-security/tree/0fbbfcc16e95426b59ed2086a44c56840b89d884

The 10011 route has upstream HomeBase 3 evidence; Pro firmware acceptance requires
live verification. A rejection is not treated as successful recognition. No face
feature or embedding libraries are requested or forwarded by this fallback.

Background still capture skips reported batteries <=10%; stored/event images
remain eligible to update without waking the camera. Unknown battery readings
are not treated as offline. Explicit user capture remains available.

Version 1.6.85 sends the same date for `start_date` and `end_date` on each
combined read. The upstream CLI documents per-day iteration, rather than a
multi-day query: https://github.com/alaraun/python-eufy-home-security/blob/0fbbfcc16e95426b59ed2086a44c56840b89d884/docs/reference/cli.md
Seven rolling days span at most eight UTC calendar dates. Longer requested
windows remain capped at eight recent daily pages and the public event limit.

Version 1.6.86 mirrors the explicit signed-session hangup in the upstream RTC
session shutdown, including failures, before closing its WebSocket:
https://github.com/mega-yfue/eufy-sdk/blob/main/src/transport/rtc/session.ts
Only the current worker's sign/session identifier is used. An owned live-still
play slot is stopped first; closing a failed control session never starts video.

Version 1.6.87 adds the upstream full SDP `call` exchange alongside compact
`scall`. Accepted calls are acknowledged before waiting for an offer; the
service-supplied TURN grant is applied before aiortc creates ICE transports.
Both formats retain peer fingerprint verification, the 50-second total budget
and signed-session cleanup. `pro_signalling_mode` defaults to `scall`; select
`call` only on installations verified to require full SDP negotiation.

An isolated Baiamonte signalling probe received an authenticated full SDP offer
with `call` after acknowledging status 200. This proves negotiation, not a
recording read or fresh image; those require separate live verification.
