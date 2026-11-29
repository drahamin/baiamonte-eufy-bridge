# Current camera wire and first-image adaptations

Release: Bridge 1.6.79, client 4.1.1-mega.53, Security 9.6.51.

## Upstream sources

- [eufy-sdk #685](https://github.com/mega-yfue/eufy-sdk/pull/685), exact
  source `f4677f34a7db2626195456b375616af6b56a661f`, November 26 bundle corpus.
  The selected data lives in `src/p2p/appLiveCatalog.json` with product hashes.
  This is a targeted adaptation of the pending source, not a switch to the
  entire beta transport or an import of untested writable properties.
- [bridge #214](https://github.com/mega-yfue/ha-eufy-sdk-bridge/pull/214):
  confirmed T8170 HEVC avoids format probing. Our transport posts raw media
  to go2rtc, so the companion takes a bounded copy of that Annex-B media
  for direct HEVC still decoding. Existing video viewers stay intact.
- Public SDK source/data is Apache-2.0; its license is shipped at
  `eufy-mega-ws/pro-events/LICENSE-eufy-sdk`.

## Key reads

RSA sends `sn`; ECC sends `station_sn`. Key kind scopes positive caches and
in-flight reads. Unspecified callers keep the existing default behavior.
Failed native reads retain compatibility; credentials and keys are not logged.

## Camera command scope

Only an own-session T8134, T8423, T8441 or T84A1, after gateway information is
known, uses these standalone definitions. The 1700/1000 JSON carries the app's
auto stream type and identifiers; stop is native 1004. Header counter follows
the connection and no invented media stream-id is added. Established GCM and
RSA/ECB keys remain in use. An unkeyed session on these models follows the
app's clear sender rather than an unnegotiated derived key. The offered media
public key still protects media. Other models, attached cameras, Pro RTC,
property writes and stored reads retain their paths. No resets, Wi-Fi changes,
automatic playback or roster changes are included.

## Still decoder scope

T8170 only: 32 queued chunks / 4 MiB maximum, individual chunks at most 2 MiB.
The single-thread decoder runs off the HA event loop. Its four-second attempt
fits inside the existing capture deadline; failure falls back to the relay.
Capture cleanup detaches the collector, drains memory and ignores late data.
It never stops another user's stream. Dimensions and JPEG size are bounded.

Offline tests establish framing and lifecycle, not camera recovery. Verify
both houses after installation, retaining their separate accounts and data.
