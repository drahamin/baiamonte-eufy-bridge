# Pro named-event recovery

The authenticated Pro RTC session reads the roster and AIC event records. Names
are resolved only through a positive person ID on an exact recording association;
a roster entry alone is never a sighting. Person and station scoping are retained.

Observed on Baiamonte on December 6, 2026: 10066 returned no usable AIC history,
whole-table history returned four recordings, and the separate `event_person_list`
read was rejected. The helper now retains `event_record_info` / `event_person_list`
associations in an AIC reply. If no associations were returned, one bounded 10011
combined history/AI page is attempted before the thumbnail phase. It has a five
second reply budget, no pagination and preserves earlier results on failure.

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
