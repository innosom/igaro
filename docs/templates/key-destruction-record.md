# Key-destruction record (ADR 0075 D12)

One record per destruction event. Fill it in at the time, keep it with the incident/continuity file, and for a platform
shutdown publish it in the public repository next to `continuity/platform-keys.json`.

**Never write key material here**: no private key, envelope, wrapped key, fingerprint of a private key, token or password.
Public key ids (`kid`) are fine.

| Field | Entry |
|---|---|
| Record id | `KD-YYYYMMDD-NN` |
| Date and time (UTC) | |
| Kind | institution exit / platform shutdown / platform key compromise |
| Institution slug and id (exit only) | |
| Final snapshot | `snapshotId`, `snapshotSha256` and `continuity_snapshots.id` of the final snapshot; `.ots` proof complete on (date) |
| Keys retired | all institution keys RETIRED or COMPROMISED on (date); kids: |
| Kids whose envelope was destroyed | output of `deploy/continuity-snapshot.sh destroy-keys` (kids only) |
| Secrets destroyed (shutdown) | tick each: `MASTER_KEY` / `AUDIT_HEAD_SIGNING_KEY` / `AUDIT_HEAD_WRAP_KEY` / `IP_HASH_KEY` / `DELIVERY_PAYLOAD_KEY` |
| Every place a copy was kept | `deploy/.env.production`; password-manager entry; KMS (if any); database backups; off-server backup copies; other: |
| How each place was destroyed | (command or method, per place) |
| Database backups covered | listed by name; backups not destroyed are listed with their prune date (about 8 weeks: 14 daily + 8 weekly) |
| Prune date for the remaining backups | |
| Audit entry written (exit only) | `institution.keys_destroyed {kids}` in the institution's chain: yes / no, seq |
| Done by (role) | |
| Witnessed by (role) | |
| Exceptions or follow-ups | |

Check before signing: the institution's `.ots` proof is complete; the export was delivered (and the institution confirmed
receipt in writing); the `README` in `continuity/<slug>/` states the final snapshot's SHA-256.
