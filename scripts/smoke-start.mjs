// Production-start smoke test (T-057): after `pnpm build`, the API must start under PLAIN node
// (no tsx, no custom conditions) and answer /api/v1/health. Catches workspace packages that export
// .ts sources (ERR_MODULE_NOT_FOUND). Test-only values.
//
// DB access: set APP_DATABASE_URL (a restricted igaro_app login), or set DATABASE_URL (owner, migrated) and the
// script gives igaro_app a throwaway password for the run and restores NOLOGIN afterwards. It REFUSES to touch
// igaro_app if that role can already log in (an operator set a real password): pass APP_DATABASE_URL then.
// The worker entry is import-checked the same way (it exits on missing config, which is fine here:
// the failure we look for is a module-resolution error, not a config error).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = String(4300 + Math.floor(Math.random() * 500));
const ownerUrl = process.env.DATABASE_URL;
let dbUrl = process.env.APP_DATABASE_URL;
let tempLogin = false;

async function ownerQuery(sql) {
  const pg = createRequire(new URL('../packages/db/package.json', import.meta.url))('pg');
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

function fail(msg, code = 1) {
  console.error('smoke-start: ' + msg);
  process.exitCode = code;
}

async function run() {
  if (!dbUrl) {
    if (!ownerUrl) return fail('APP_DATABASE_URL, or DATABASE_URL (owner, migrated), is required', 2);
    const role = await ownerQuery(`SELECT rolcanlogin FROM pg_roles WHERE rolname = 'igaro_app'`);
    if (role.rowCount === 0) return fail('role igaro_app not found: run the migrations first', 2);
    if (role.rows[0].rolcanlogin) return fail('igaro_app can already log in; set APP_DATABASE_URL instead of DATABASE_URL', 2);
    const password = randomBytes(16).toString('hex');
    tempLogin = true;
    await ownerQuery(`ALTER ROLE igaro_app WITH LOGIN PASSWORD '${password}'`);
    const u = new URL(ownerUrl);
    u.username = 'igaro_app';
    u.password = password;
    dbUrl = u.toString();
  }

  // 1. Worker: plain-node import must not fail module resolution.
  const w = spawnSync(process.execPath, ['apps/worker/dist/main.js'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, WORKER_DATABASE_URL: '', APP_DATABASE_URL: '' },
  });
  if (/ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|Cannot find (module|package)/.test(`${w.stderr}${w.stdout}`)) {
    return fail('worker failed module resolution\n' + w.stderr);
  }
  console.log('worker: modules resolve under plain node');

  // 2. API: start and poll /health.
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    APP_DATABASE_URL: dbUrl,
    MASTER_KEY: randomBytes(32).toString('base64'),
    PORT: port,
    API_HOST: '127.0.0.1',
  };
  const child = spawn(process.execPath, ['apps/api/dist/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let exited = false;
  child.on('exit', () => (exited = true));

  let ok = false;
  for (let i = 0; i < 60 && !exited && !ok; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      ok = res.status === 200;
    } catch {
      /* not up yet */
    }
  }
  child.kill('SIGTERM');
  if (!ok) return fail('API did not return 200 from /api/v1/health\n' + out.slice(-2000));
  console.log('api: GET /api/v1/health -> 200 under plain node');
}

try {
  await run();
} catch (e) {
  fail(`${e instanceof Error ? e.message : String(e)}`);
} finally {
  // Restore the migration's default: igaro_app cannot log in until an operator sets a password.
  if (tempLogin) await ownerQuery('ALTER ROLE igaro_app WITH NOLOGIN PASSWORD NULL');
}
