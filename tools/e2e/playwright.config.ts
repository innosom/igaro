import { defineConfig } from '@playwright/test';

// The demo script drives an already running stack (web, API, worker, Postgres, MinIO, Mailpit); see README.md.
// It is one ordered story, so: one worker, no parallelism, no retries (a retry would repeat side effects).
export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.ts/,
  // Refuses to run unless E2E_DATABASE_URL names an "e2e" database (T-101, ADR 0068).
  globalSetup: './tests/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  maxFailures: 1, // the specs are ordered stories: stop at the first failure instead of piling up side effects
  timeout: 5 * 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    // Fail fast: an outdated selector should stop a step in 15 s, not after the 5 minute test timeout.
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    // CHROME=/path/to/chrome (or chromium) uses an installed browser instead of the one `e2e:install` downloads.
    ...(process.env.CHROME ? { launchOptions: { executablePath: process.env.CHROME } } : {}),
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Traces and screenshots can contain tokens in URLs; they stay local (test-results/ is git-ignored). Never upload them as CI artefacts.
  },
});
