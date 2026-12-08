# Catalog, connection and S380 telemetry update

Release: bridge 1.6.92, client 4.1.1-mega.62, Security 9.6.65.

Adapted protocol facts from [SDK #685](https://github.com/mega-yfue/eufy-sdk/pull/685), source `4272fbe83d6076e318da8a2041991059ced71a0e`, and [SDK #737](https://github.com/mega-yfue/eufy-sdk/pull/737), source `d6beda01c67356b253870c025bde6502ab4130c8`.

Product descriptions use `product_codes`, empty `code_time_map` (request full descriptions), `rn_bundle_version: 9.9.9.9`, `use_network_version: true`, and `x-accept-encoding: gzip`. Inflated data is bounded at 8 MiB. An eight-second batch timeout permits sequential single-product reads within a shared thirty-second budget. Permission failures never fan out. Last-good descriptions are bounded to 64 and scoped to the authentication token. Only schema counts appear in diagnostics; no bundle URLs or values are exposed. Numeric parameter catalogs remain separate: a thing identifier cannot safely name an observed numeric ID without its product's bundle mapping. No new write controls are inferred.

Signed HTTP 403/463 error codes re-exchange once, retaining fresh nonce/signature and authentication guards. Non-JSON HTTP/WAF failures do not retry. The complete PPCS relay (#665/#474) and successor native RTC stack (#685) are not drop-in changes to the legacy client. They remain separate migrations; this release does not claim their cold-start performance.

The S380 request is 1350/1307 with inner 11001 on station channel 255. Only successful reports update telemetry. Units follow the explicit `disk_size_1024`, `video_size` and `video_used` MiB fields, converted to GiB. Unknown units, negative, non-finite or inconsistent reports stay unknown. Device paths and disk identifiers are excluded. The read is restricted to T8030; T9000 has a different transport and is not sent a guessed legacy storage command. Scalar sensors update on their own station events and never open video.
