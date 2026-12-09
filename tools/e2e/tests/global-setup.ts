// Playwright globalSetup: refuse to run unless the stack under test uses an E2E database (T-101, ADR 0068).
// Runs before any test, so before any institution is created. Read-only: it only logs in and runs SELECTs.
// Error messages never contain URLs, passwords, cookies or tokens.
import pg from 'pg';
import { assertE2eDatabase } from './db-guard.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id of the platform admin as the RUNNING API sees it (login, then /auth/me with the session cookie). */
async function apiUserId(): Promise<string> {
  const email = process.env.E2E_PLATFORM_EMAIL;
  const password = process.env.E2E_PLATFORM_PASSWORD;
  if (!email || !password) throw new Error('E2E_PLATFORM_EMAIL and E2E_PLATFORM_PASSWORD are required (see tools/e2e/README.md).');
  const base = (process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  try {
    const login = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!login.ok) {
      throw new Error(`the platform admin could not log in through the API (HTTP ${login.status}). Is the stack running, and is the admin seeded in the e2e database with this password?`);
    }
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const meRes = await fetch(`${base}/api/v1/auth/me`, { headers: { Accept: 'application/json', Cookie: cookie } });
    if (!meRes.ok) throw new Error(`the API refused /auth/me after login (HTTP ${meRes.status}).`);
    const me = (await meRes.json()) as { user?: { id?: unknown } };
    const id = me.user?.id;
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('the API returned no usable user id from /auth/me.');
    return id;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('the ')) throw new Error(`E2E stack check failed: ${e.message}`);
    throw new Error('E2E stack check failed: could not reach the API through E2E_BASE_URL. Start the stack first.');
  }
}

export default async function globalSetup(): Promise<void> {
  const expected = assertE2eDatabase(process.env.E2E_DATABASE_URL);
  const client = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await client.connect();
  try {
    // Confirm the connection really lands on that database (a URL can be rewritten by PG* environment variables).
    const { rows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    const actual = rows[0]?.db ?? '';
    if (!/e2e/i.test(actual) || actual !== expected) {
      throw new Error(`E2E_DATABASE_URL connected to "${actual}", expected an "e2e" database named "${expected}". Refusing to run.`);
    }

    // The API under test must use this same database: the platform admin it logs in must exist here.
    const userId = await apiUserId();
    const found = await client.query('SELECT 1 FROM users WHERE id = $1 AND institution_id IS NULL', [userId]);
    if (found.rowCount !== 1) {
      throw new Error(
        'The API at E2E_BASE_URL is not using the E2E database: the platform admin it logged in does not exist in E2E_DATABASE_URL. Restart the API and worker with the e2e DATABASE_URL (see tools/e2e/README.md). Refusing to run.',
      );
    }
  } finally {
    await client.end();
  }
}
