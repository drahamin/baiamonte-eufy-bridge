# Baiamonte eufy Bridge

`pro_session_compatibility` is off by default. It selects the earlier portal session
message envelope for Pro firmware comparison while retaining Mega authentication,
WEB service discovery, bounded table reads and graceful peer cleanup. Enable it
only when comparison against the default envelope demonstrates a better result.

Home Assistant add-on providing the schema-21 Eufy WebSocket service with Mega v6 login/push fixes,
native-only E10 inventory, HomeBase Pro support, read-only OTA discovery, an ingress status
dashboard, push-thumbnail retries, v2 thumbnail decoding, and a persistent last-event image cache.

See the [full repository README](../README.md) and the **Documentation** tab after installation. The
distinct Baiamonte slug prevents this add-on from overwriting either upstream add-on.

### Relay and native Pro control

Release 1.6.93 completes the PPCS relay fallback on an already requested camera
connection. Relay discovery starts after lookup acceptance, validates the listed
endpoint and device identifier, and stops on direct success, cancellation or the
45-second overall connect deadline. It does not open background live views.

`pro_rtc_transport` selects `web` (compatibility default), `auto`, or `native`.
Auto tries the pinned app-native UDP signalling, ICE and KCP control stack for
up to 18 seconds before returning to Web within the existing shared 50-second
helper budget. Native controls only the existing read-only Pro roster, event and
stored-thumbnail queries. Explicit still captures keep the verified Web media
path in every mode. Native PM video is not enabled by this release.

The isolated worker uses the current account's exact station record, keeps its
signalling cache separate from the SDK session file, scopes it to account and
station, restricts file permissions, bounds reassembly and outstanding requests,
and closes only its own sessions. No push registration, account migration,
external recognition, camera settings or hardware restarts are involved.
