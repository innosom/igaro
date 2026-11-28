# ADR 0043: workspace packages export built JS by default (T-057)

Status: accepted (recommended option taken under the owner's standing permission). Amends ADR 0024.

## Problem
`@igaro/core` and `@igaro/db` exported `./src/*.ts`, so `node apps/api/dist/server.js` and
`node apps/worker/dist/main.js` failed with `ERR_MODULE_NOT_FOUND` outside tsx/vitest.

## Decision
- Each runtime-imported workspace package exports `types` -> src, `igaro-src` -> src, `default` -> `dist/index.js`.
  Plain Node therefore loads compiled JS with no flags. `pnpm -r build` already orders packages topologically.
- Vitest configs of the dependents set `resolve.conditions: ['igaro-src']`, so tests run against source without a build.
- `@igaro/db/testing` stays on source (test-only). The `igaro-dist` condition of ADR 0024 is retired (now the default).
- `pnpm smoke:start` (`scripts/smoke-start.mjs`) runs after `pnpm build`: the API under plain node must return 200 from
  `/api/v1/health`, and the worker entry must not fail module resolution. With only the owner `DATABASE_URL` it gives
  `igaro_app` a throwaway password and always restores NOLOGIN; it refuses if `igaro_app` can already log in.

## Consequences / follow-ups
- Tests run against `src`, production runs `dist`: CI should run `pnpm build && pnpm smoke:start` (docs/ci-proposals.md).
- Test files are still emitted into `dist` (pre-existing for core); harmless, tidy-up optional.
