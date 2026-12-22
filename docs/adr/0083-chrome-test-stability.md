# ADR 0083: Stable real-Chrome tests in the worker (T-128)

Status: accepted (recommended option taken under the owner's standing permission).

## Context
`card-design.integration.test.ts` failed once in CI with puppeteer "Timed out after 30000 ms while waiting for the WS
endpoint URL". Several worker test files launch real headless Chrome, and vitest ran those files in parallel on a small
runner, so launches competed for CPU and memory. Each render launches its own short-lived browser (no browser is shared
or left open), so a leaked browser is not the cause.

## Decision
1. Worker test files run one after another (`fileParallelism: false` in `apps/worker/vitest.config.ts`).
2. Chrome tests use a 60 s launch ceiling (`TEST_CHROME_TIMEOUT_MS`) and `withLaunchRetry`, which retries a render once,
   only when the error is the WS-endpoint launch timeout (`src/chrome-test-util.ts`). Other errors surface unchanged.
3. Production code, launch flags (sandbox, host-resolver rules) and the 30 s default are unchanged.

## Consequences
Worker suite is slower (about 110 s). A real launch problem still fails the test after one retry.
