// Test-only helpers for the real-Chrome tests (T-128). Production code and the locked-down launch flags are unchanged.
// Chrome launches in several test files used to run in parallel on small CI runners and sometimes hit puppeteer's
// "Timed out waiting for the WS endpoint URL". Files now run one after another (vitest.config.ts: fileParallelism
// false), the launch gets a longer ceiling here, and a launch timeout (and only that) is retried once.
import type { CardRenderer, RenderRequest, RenderedCard } from './card-render.js';

/** Launch ceiling for tests, longer than the production default of 30 s. */
export const TEST_CHROME_TIMEOUT_MS = 60_000;

const isLaunchTimeout = (e: unknown): boolean => e instanceof Error && /WS endpoint URL/i.test(e.message);

/** Wraps a renderer so a Chrome launch timeout is retried once. Render errors of any other kind surface unchanged. */
export function withLaunchRetry<T extends CardRenderer>(inner: T): T {
  const wrapped = Object.create(inner) as T;
  wrapped.render = async (req: RenderRequest): Promise<RenderedCard> => {
    try {
      return await inner.render(req);
    } catch (e) {
      if (!isLaunchTimeout(e)) throw e;
      return inner.render(req);
    }
  };
  return wrapped;
}
