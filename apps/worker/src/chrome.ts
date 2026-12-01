// Locked-down headless Chrome, shared by card.render (ADR 0028) and design.asset.process (ADR 0052 (d)).
// One short-lived browser per job: no state is shared between credentials, assets or tenants.
import puppeteer, { type Browser } from 'puppeteer-core';

export interface ChromeOptions {
  /** Absolute path to the Chrome/Chromium executable (env CHROME_PATH). */
  executablePath: string;
  /** Needed in some containers (no user namespaces). Off by default (env CHROME_NO_SANDBOX=true). Refused in production. */
  noSandbox?: boolean;
  timeoutMs?: number;
  /** Ceiling for one DevTools protocol call in ms (default 120 000). */
  protocolTimeoutMs?: number;
}

/** The sandbox stays on unless noSandbox is set; nothing resolves (also blocked by request interception in the callers). */
export function launchLockedChrome(opts: ChromeOptions, timeout: number): Promise<Browser> {
  return puppeteer.launch({
    executablePath: opts.executablePath,
    headless: true,
    timeout,
    // Explicit ceiling for any single DevTools call, so a wedged renderer cannot hang a job for puppeteer's own default.
    protocolTimeout: opts.protocolTimeoutMs ?? 120_000,
    args: [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      // Defence in depth: nothing resolves, in addition to request interception in the callers.
      '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(opts.noSandbox ? ['--no-sandbox'] : []),
    ],
  });
}
