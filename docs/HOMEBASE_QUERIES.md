# HomeBase diagnostic queries

Use **Developer Tools → Actions**, the authenticated Home Assistant WebSocket
`call_service` command with response collection, or the Home Assistant REST API.
Both actions require a Home Assistant administrator. The station and cloud operations below
accept runtime inputs. There is no raw opcode, arbitrary URL, arbitrary header, separate login,
permission change, or live/capture operation in either action.

The cloud action requires a companion and bridge that advertise this feature. The station action
uses the installed bridge's existing station reads.

| Action | Query | Target and runtime inputs | Result |
| --- | --- | --- | --- |
| `eufy_security.homebase_query` | `station_status` | Exact primary-inventory S380 or Pro serial | Cached firmware, connection, storage metadata presence and query choices |
| | `s380_recordings`, `s380_recording_dates` | Exact S380, one to seven station-local calendar dates, optional paired camera and supported event/detection/storage filters | Received and attributed row counts, or a station return code |
| | `s380_storage` | Exact S380 | Acknowledges the storage request; read updated telemetry with `station_status` |
| | `pro_recordings` | Exact Pro, one to seven UTC calendar dates, optional paired camera and limit | AIC row counts; camera attribution is local because the Pro request reads its station index |
| `eufy_security.homebase_cloud_query` | `hub_inventory` | `primary` plus an exact local station serial, or `guest` plus its currently discovered S380 parent | Exact target presence and optional name match using Eufy's security inventory |
| | `device_descriptor` | The same profile and target rules; optional `category` of `none` or `eufy_home` | Exact target presence and optional name match, or safe error stage and response codes |

For the Guest-only `guest_camera_inventory` query, supply only `profile: guest` and the
query. It compares the exact configured Guest camera, parent and channel against the security
device list. Conflicting or incomplete rows leave the relationship unverified. The response
contains no serials, channel numbers, connection data or recording information.

When one exact hub row reports a recognized HomeBase model and numeric version fields,
`hub_inventory` can return its cloud-reported model, firmware and hardware version.
It uses the existing cloud request and makes no station or storage query.

Only one diagnostic cloud read is admitted at a time. The Guest action uses the existing
separate session and its confirmed camera-parent scope. It returns `scope_missing` if that
scope cannot be established. A cloud result of `stationPresent: false` means that this
response did not include the target. It does not establish permission for a different
endpoint or for live video.

## A/B inventory test

First run `hub_inventory` with `profile: primary`, the verified Barbadori S380 serial,
and `expected_name: Barbadori`. Then use `profile: guest` and
`expected_name: Warehouse Solar` with no supplied serial. Each call compares only the
parent established for that session. An owner result for Barbadori alone validates the read,
while a camera-only Guest comparison on the **same** hub isolates the effect of account scope.

Example for the Guest check using a Home Assistant administrator token already stored in
your environment:

```sh
curl --fail-with-body --silent --show-error \
  -H "Authorization: Bearer ${HA_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  --data '{"profile":"guest","query":"hub_inventory","expected_name":"Warehouse Solar"}' \
  "${HA_URL}/api/services/eufy_security/homebase_cloud_query?return_response"
```

The same URL pattern applies to `homebase_query`. For an S380 recording date check, use
`{"station_serial":"<configured S380 serial>","query":"s380_recording_dates","start_date":"2026-12-10"}`.
Actions return counts and fixed diagnostics without recording paths, keys, credentials,
or unfiltered cloud device lists.


## Guest recordings and TV snapshots

With `guest_s380_saved_media_archive` enabled, a restored isolated Guest session and
its continuous push listener can save recordings named by fresh, exactly matched alerts.
The bridge waits for the clip to settle, keeps at most the newest waiting alert while a
download is active, and skips duplicate or older events already archived. The existing
one-shot diagnostic remains counter-only when archiving is disabled. Direct catalog
reads and backfill are outside this workflow.

`guest_saved_download_account` is an advanced trial for a HomeBase that answers the saved-download
command with `-104 INVALID_ACCOUNT`. The default, `member`, names the Guest's own member id.
`selector` names the id Eufy reports for the station instead, and only in that one command. Membership
verification, the cipher lookup and every other command stay bound to the Guest identity, and an
invalid or missing selector falls back to `member`. Each saved-download setup logs
`Separate Guest S380 account forms`: the label in use plus whether a selector exists, whether it
differs from the member id, and whether a short user id exists, with no identifiers.

The archive requires an accepted command, complete media with a provider end marker,
and a successful local MP4 decode before publishing. The bridge retains up to eight
clips for the configured Guest scope and updates the existing image entity with a JPEG
from the saved clip. For equally dated stills, the higher native pixel count wins.
No live camera request is part of this workflow. A rejected download pauses archiving
for the running listener.

Home Assistant administrators can refresh, play and download clips in **Guest recordings**
on the Eufy panel. The TV continues to consume the cached image entity.
