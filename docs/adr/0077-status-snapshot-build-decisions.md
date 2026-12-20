# ADR 0077: Status snapshot build decisions (T-120)

Status: accepted (recommended option taken under the owner's standing permission).

Builds ADR 0075 D4-D6, D10. Decisions the ADR left open:
1. Exit codes 6 to 8 live in a separate `SNAPSHOT_EXIT`; `EXIT` (0-5) is unchanged. T-124 must add them to the `/developers` doc list.
2. For erased (tombstone) files the consistency check (D10 step 8) runs before status/expiry; inconsistent gives exit 1 (fail safe).
3. A present `.ots` file that does not commit to the snapshot SHA-256 gives exit 1.
4. With a snapshot, the credential must be a local file; only an explicit `--keys-url` is fetched.
5. v1 validator extra rules (no byte change): `issuerKeyId` must be a snapshot key, no self-supersede, `seq >= 1`, strict kid/number/slug formats; a duplicate `dataHash` is exit 1 in the CLI.
6. The CLI refuses non-regular files (FIFO/devices) so the size cap cannot be bypassed.

Open follow-ups (Low): refuse a platform signer whose `retiredAt` precedes `asOf`; make the builder refuse duplicate `dataHash`.
