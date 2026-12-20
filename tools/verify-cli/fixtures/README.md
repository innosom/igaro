Fixed test vectors for igaro-verify. They reuse the igaro.credential.v1 golden vector from
`packages/core/src/credential.test.ts` (RFC 8032 test-1 key, a public test key; the salt is a fixed test value, not a secret).
These bytes must never change; a new schemaVersion gets new fixtures.

    pnpm --filter @igaro/verify-cli build
    node --conditions=igaro-dist tools/verify-cli/dist/bin.js tools/verify-cli/fixtures/golden-credential.json \
      --keys tools/verify-cli/fixtures/golden-keys.json --now 2027-01-01T00:00:00Z

Status snapshot (ADR 0075, T-120): `igaro-status-eau-20261215T120000Z.json` and `.sig.json` are the frozen
igaro.status-snapshot.v1 / igaro.status-snapshot.sig.v1 golden set of `packages/core/src/status-snapshot.test.ts`
(SHA-256 `6823693984050e3d69a60dd1ecebbd925c36847a4951210dd082bff4470d2048`, exact RFC 8785 bytes, no trailing newline;
excluded from prettier and line-ending conversion). `golden-platform-keys.json` holds the platform head public key, the
RFC 8032 test-2 key. The golden credential is ACTIVE in it (exit 0); the golden erased credential is inconsistent with
it (exit 1).

    node --conditions=igaro-dist tools/verify-cli/dist/bin.js tools/verify-cli/fixtures/golden-credential.json \
      --status-snapshot tools/verify-cli/fixtures/igaro-status-eau-20261215T120000Z.json \
      --platform-keys tools/verify-cli/fixtures/golden-platform-keys.json \
      --expect-sha256 6823693984050e3d69a60dd1ecebbd925c36847a4951210dd082bff4470d2048 --now 2027-01-01T00:00:00Z
