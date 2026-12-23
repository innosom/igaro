# CI proposals

## T-057 (ADR 0043): production-start smoke test
After the build step, with Postgres migrated (owner `DATABASE_URL`, throwaway DB only), add `pnpm build` then
`pnpm smoke:start`. It proves the API and worker entries resolve all workspace packages under plain node.

## P-004 (T-047, ADR 0035): deny /api/v1/internal at the ingress
Defence in depth only (the app already refuses it). In the staging/production ingress config return 404 for
`/api/v1/internal/`. No `.github/` change is needed for T-047.

Agents cannot edit `.github/`. Proposed changes are described here for the owner to apply.

## P-001: Quality gate workflow (T-003)

Check the existing `.github/workflows/ci.yml` against this proposal. If it already runs the
same steps, no action is needed. Otherwise add or merge:

```yaml
name: ci
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    services:
      postgres:
        image: postgres:16-alpine
        env:
          POSTGRES_USER: postgres
          POSTGRES_PASSWORD: postgres
          POSTGRES_DB: igaro_test
        ports: ["5432:5432"]
        options: >-
          --health-cmd "pg_isready -U postgres"
          --health-interval 5s --health-timeout 5s --health-retries 10
    env:
      # Test-only values. Never put real secrets here.
      DATABASE_URL: postgresql://postgres:postgres@localhost:5432/igaro_test
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4   # version comes from packageManager in package.json
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
      - run: pnpm typecheck
      - run: pnpm build
      - run: pnpm test
      - run: pnpm audit --prod --audit-level=high
```

Notes:
- DB-backed tests (T-012) will need a migrate step before `pnpm test`; add it when T-005 lands.
- Pin third-party actions to commit SHAs once the owner chooses a policy.
- Follow-up for `docker-compose.yml` (not under `.github/`): pin the `mailpit`, `minio` and `mc` image tags instead of `latest`.

## T-048: Playwright demo script (proposal, not applied)

`tools/e2e` (`@igaro/e2e`) holds the Playwright demo script. It is not run by `pnpm test` (the package has no `test`
script). Suggested separate workflow, nightly and on demand against a local compose stack (never staging: steps 12-13 need a Postgres superuser) with Postgres, MinIO,
Mailpit, API, worker and web started, never on every PR:

```yaml
name: igaro-e2e
on:
  workflow_dispatch:
  schedule: [{ cron: "30 3 * * *" }]
jobs:
  e2e:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm --filter @igaro/e2e exec playwright install --with-deps chromium
      # bring up the stack here (docker compose up -d; migrate; seed; start api, worker, web) and wait for /api/v1/health
      - run: pnpm e2e
        env:
          E2E_BASE_URL: http://127.0.0.1:3000
          E2E_PLATFORM_EMAIL: ${{ secrets.E2E_PLATFORM_EMAIL }}
          E2E_PLATFORM_PASSWORD: ${{ secrets.E2E_PLATFORM_PASSWORD }}
          E2E_IMPORT_ROWS: "500"
          E2E_DATABASE_URL: postgresql://postgres:postgres@127.0.0.1:5432/igaro   # throwaway compose Postgres only (test value); NEVER a staging secret
```

Do not upload `tools/e2e/test-results/`: traces and screenshots can contain one-time tokens in URLs.
The existing `pnpm install --frozen-lockfile` step needs the updated `pnpm-lock.yaml` (adds `@playwright/test`).

## P-005 (owner request 2026-12-22): let the reviewer clear a "tests not run" blocker it has resolved

**Problem.** When the build agent cannot install dependencies in its unattended run, it opens the PR with
`BLOCKED: tests not run…`. The reviewer then installs, runs lint, typecheck and every test, and approves, but the merge
step in `igaro-review.yml` refuses any PR whose body contains `BLOCKED:`, so the PR gets `needs-human` even though nothing
is left for the owner (PR #134, T-129). Clearing it by hand weakens the habit the guard exists for.

**Proposal.** Use a separate marker for this one mechanical blocker, so it can clear itself only with evidence, while every
other `BLOCKED:` (owner, product or security questions) still stops the merge.

1. `igaro-build.yml`, build agent prompt: when tests could not be run, write `TESTS-NOT-RUN:` (with the reason) instead of
   `BLOCKED:`. Use `BLOCKED:` only for questions that need the owner.
2. `igaro-review.yml`, "Merge or hand to the owner" step: after the existing checks, and only when the independent test
   step passed, replace the marker line with a dated note instead of blocking:

```yaml
          reason=""
          [ "$verdict" = "APPROVE" ] || reason="the reviewer agent did not approve"
          [ "${{ steps.tests.outputs.ok }}" = "1" ] || reason="tests failed when re-run independently"
          grep -q "BLOCKED:" <<<"$body" && reason="the PR has an open BLOCKED question"
          if [ -z "$reason" ] && grep -q "^TESTS-NOT-RUN:" <<<"$body"; then
            # Resolved by this run's independent test step; keep the original line visible.
            new=$(sed -E "s/^TESTS-NOT-RUN:(.*)$/Resolved by the reviewer run ${GITHUB_RUN_ID}: tests passed when re-run independently. (Was: tests not run:\1)/" <<<"$body")
            gh pr edit "$num" --repo "$GITHUB_REPOSITORY" --body "$new"
          fi
```

   Keep the existing `if [ -n "$reason" ]` block and the merge unchanged after it. A `TESTS-NOT-RUN:` line with failing
   tests still ends in `needs-human` (the tests check sets `reason`).
3. Reviewer prompt (step 5): a `TESTS-NOT-RUN:` line alone is not a reason to REJECT; `BLOCKED:` keeps its meaning.

**Safety.** The note only clears when the reviewer approves AND the script's own independent test run passes; the run id
in the note points to the evidence, and GitHub keeps the PR edit history. No other `BLOCKED:` text is ever edited by CI.
Owner applies this (agents never edit `.github/`).
