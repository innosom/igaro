/* global process, console, URL */
// Creates the dedicated E2E database if missing, migrates it and seeds the platform admin (T-101, ADR 0068).
//
//   E2E_ADMIN_DATABASE_URL=postgresql://<superuser>:<pw>@127.0.0.1:5432/postgres \
//   E2E_PLATFORM_PASSWORD='<password for the seeded platform admin>' \
//   pnpm --filter @igaro/e2e e2e:db
//
// Variables:
//   E2E_ADMIN_DATABASE_URL  required: superuser URL used to CREATE DATABASE (its own database is only used to connect)
//   E2E_DB_NAME             optional: database to create, default igaro_e2e; must contain "e2e"
//   E2E_PLATFORM_EMAIL      optional: default platform-admin@igaro.test
//   E2E_PLATFORM_PASSWORD   optional: default is the seed's test-only password (allowed here: throwaway database)
// It prints the E2E_DATABASE_URL to use for the test run, with the password masked.
// The seed also creates the demo institution (eau) in the e2e database.
// Never touches any database whose name lacks "e2e". Never deletes anything.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function fail(message) {
  console.error(`e2e:db failed: ${message}`);
  process.exit(1);
}

const adminUrl = process.env.E2E_ADMIN_DATABASE_URL;
if (!adminUrl) fail('E2E_ADMIN_DATABASE_URL is required (a superuser connection URL). See tools/e2e/README.md.');

const dbName = process.env.E2E_DB_NAME ?? 'igaro_e2e';
if (!/^[A-Za-z0-9_]+$/.test(dbName)) fail('E2E_DB_NAME may only contain letters, digits and underscores.');
if (dbName.length > 63) fail('E2E_DB_NAME is longer than 63 characters (the Postgres identifier limit).');
if (!/e2e/i.test(dbName)) fail(`E2E_DB_NAME "${dbName}" must contain "e2e"; refusing to use anything that could be the demo database.`);

let target;
try {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  target = u.toString();
} catch {
  fail('E2E_ADMIN_DATABASE_URL is not a valid URL.');
}

const admin = new pg.Client({ connectionString: adminUrl });
try {
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (rowCount === 0) {
    await admin.query(`CREATE DATABASE "${dbName}"`); // dbName is validated above
    console.log(`created database ${dbName}`);
  } else {
    console.log(`database ${dbName} already exists`);
  }
} catch (e) {
  fail(`could not create or check the database [${e?.code ?? 'ERROR'}]: ${e?.message ?? ''}`);
} finally {
  await admin.end().catch(() => undefined);
}

const env = {
  ...process.env,
  DATABASE_URL: target,
  SEED_ALLOW_TEST_PASSWORD: '1',
  ...(process.env.E2E_PLATFORM_EMAIL ? { SEED_ADMIN_EMAIL: process.env.E2E_PLATFORM_EMAIL } : {}),
  ...(process.env.E2E_PLATFORM_PASSWORD ? { SEED_ADMIN_PASSWORD: process.env.E2E_PLATFORM_PASSWORD } : {}),
};

function run(label, args) {
  const r = spawnSync('pnpm', args, { cwd: repoRoot, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) fail(`${label} exited with status ${r.status ?? 'unknown'}`);
}

run('prisma migrate deploy', ['--filter', '@igaro/db', 'migrate']);
run('seed', ['--filter', '@igaro/db', 'seed']);

console.log('');
console.log(`E2E database ready: ${dbName}`);
console.log('Start the API and worker with DATABASE_URL (and the app/worker role URLs) pointing at this database, then run the tests with:');
const masked = new URL(target);
if (masked.password) masked.password = '********';
console.log(`  E2E_DATABASE_URL='${masked.toString()}'   (replace ******** with the password of the superuser you used)`);
