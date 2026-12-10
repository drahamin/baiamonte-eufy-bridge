# Miami saved-only companion rollout

The optional capture interlock does not replace or edit scheduled automations.
While a rollout is active, physical snapshot admission is denied in both the
companion maintenance worker and camera capture service (including automations
that call that service). A capture due during the window is not queued. The
normal next scheduled run is unchanged. Reading saved catalogs, stills or
recordings does not use this interlock. Do not use live, manual stream, PTZ, or
any other physical camera controls during verification.

Before restarting Home Assistant, stage and verify a private regular marker
at `/config/.storage/baiamonte_eufy_capture_rollout_guard` (relative to the
configured HA path). Write an atomic replacement only if no marker already
exists; use mode `0600` and the same OS owner as Home Assistant. Its JSON keys
are exactly `entry_id` (the installed Miami Eufy config-entry ID),
`issued_at` and `expires_at` (absolute UTC ISO timestamps). Use an expiry
within 45 minutes that leaves enough margin for installation, restart, saved
tests and rollback. Verify the host clock and exact ownership privately; do not
print or share config-entry credentials. Do not start testing if the remaining
window is inadequate. Stage this before the first boot of the guarded artifact;
the previously running build does not honor the marker and no previously
admitted operation is cancelled by it.

Capture blockers include a present malformed marker, mismatched entry, wrong
file owner/mode and unreadable contents. After testing, remove only the marker
created for this rollout, after verifying ownership and contents still match.
An intact, valid marker also releases automatically at its deadline; invalid
markers require operator cleanup. Do not treat automatic expiry as permission
to keep testing. Rollback to an unguarded build requires a separate no-wake
plan; the marker does not protect an older version that cannot read it.
