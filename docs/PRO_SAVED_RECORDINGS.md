# HomeBase Pro saved-event playback

The 6.1.51 iOS application (build 261202205916) contains a record-ID playback path in MegaRNModule's `BCRecordListVideoPlayVC.sendHistoryVideoCommandWithFist:`. The relevant protocol is independent of a legacy `storage_path`:

- Outer command 1700 with a `commandType:6001` / `data` JSON body, distinct from the 1350 `cmd` / `payload` table-query envelope. Native header version 1, no sealing or extra trailing data flags.
- Start payload: `{"cmd":0,"play_speed":1,"play_type":1,"record_id":<retained event record ID>}`.
- Stop payload: the same binding with `cmd:3`.
- Native start iValue 100 allocates a playback flag (10–250) into XZYH channel and stream fields; on each fresh owned helper connection the initial flag is 10. Stop iValue 103 uses the normal camera-channel envelope and does not allocate another playback flag. AIC evidence playback has a separate app mode (4) and relation-list fields; that mode is not inferred or enabled here.
- The native BC_P2PClient playback/download receivers distinguish playback video (1300 and 1302) audio (1301), and a playback-finished frame (1303, playback flag in header byte 14); the distinct file-download flow uses 1304. Unknown or encrypted layouts are refused until separately verified.

The implementation uses the existing owned RTC/SCTP media path and the bridge's single Pro admission lane. It never starts a live camera view. Identifiers come from the authenticated event's retained record and camera association. It accepts no filesystem guess, external URL or arbitrary JSON command.

The initial explicit transfer has an 8 MiB video limit and a 118-second total helper deadline. Video is forwarded in 32 KiB chunks; a full recording is never sent as one huge JSON-array message. The app also finishes from its recording timing when no finish notification arrives. The companion supplies retained duration/frame bounds for that fallback: distinct frame timestamps must reach those bounds, trailing frames drain before owned stop, and the entire bounded stream must decode to the expected frame count. Idle time alone never completes a clip. Stop is sent only after a positive admission acknowledgement, and only for this caller's bound record. Existing cached stills remain the fallback.

Video availability and multi-frame recognition remain unadvertised until real-device playback and same-event provenance pass field verification. The initial field targets are a doorbell and an attached battery camera. No private app binary, image, recording, credential, device ID or account data is included in this source tree.

A receive-admission repair also applies to legacy stored downloads: subscribing before dispatch prevents the first fast frames being lost, while a transfer finishing before the command response must not be resurrected afterward.

A command channel which never opens is bounded to 25 seconds. One new connection is allowed only after an unsent call has completed owned cleanup; sent or refused playback, authentication failures and partial transfers are never retried by this recovery path. HEVC MP4s use hvc1 and fast-start metadata, and concurrent readers of one retained event share one transfer.
