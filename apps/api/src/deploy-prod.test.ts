// T-063: the production deployment kit (deploy/). The compose file is structurally sound and exposes only Caddy, the
// variables it hands to the api and the worker are accepted by their production config, and the production config refuses
// to start while ANY variable still holds a placeholder. Test-only values; nothing here is a real secret.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSigningKey, parseMasterKey } from '@igaro/core';
import { loadWorkerConfig } from '@igaro/worker';
import { load as loadYaml } from 'js-yaml';
import { afterAll, describe, expect, it } from 'vitest';
import { assertNoPlaceholders, ConfigError, isPrivateHttpAllowed, loadConfig } from './config.js';

const DEPLOY = fileURLToPath(new URL('../../../deploy/', import.meta.url));
const COMPOSE = join(DEPLOY, 'compose.prod.yml');
const EXAMPLE = join(DEPLOY, '.env.production.example');

interface Service {
  image?: string;
  ports?: string[];
  profiles?: string[];
  environment?: Record<string, string>;
  networks?: string[] | Record<string, unknown>;
  security_opt?: string[];
  cap_drop?: string[];
  read_only?: boolean;
  depends_on?: unknown;
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
}

const composeText = readFileSync(COMPOSE, 'utf8');
/** Applies YAML `<<` merge keys (Docker Compose does; the installed js-yaml leaves them as a literal "<<" key). */
function expandMerges(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(expandMerges);
  if (node === null || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const merged = src['<<'] as Record<string, unknown> | undefined;
  if (merged && typeof merged === 'object') {
    for (const [k, v] of Object.entries(expandMerges(merged) as Record<string, unknown>)) out[k] = v;
  }
  for (const [k, v] of Object.entries(src)) if (k !== '<<') out[k] = expandMerges(v);
  return out;
}
const compose = expandMerges(loadYaml(composeText)) as Compose;

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}
const example = parseEnvFile(readFileSync(EXAMPLE, 'utf8'));

/** Docker Compose interpolation: ${V}, ${V:-default}, ${V:?message}. Unset (or empty with :-/:?) falls back / throws. */
function interpolate(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{([A-Z0-9_]+)(?:(:-|:\?)([^}]*))?\}/g, (_m, name: string, op?: string, arg?: string) => {
    const v = vars[name];
    if (v !== undefined && v !== '') return v;
    if (op === ':-') return arg ?? '';
    if (op === ':?') throw new Error(`missing ${name}: ${arg}`);
    return '';
  });
}

function serviceEnv(name: string, vars: Record<string, string>): Record<string, string> {
  const env = compose.services[name]!.environment ?? {};
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, interpolate(String(v), vars)]));
}

/** A complete, valid set of values for every variable the compose file reads (what an operator ends up with). */
function filledVars(overrides: Record<string, string> = {}): Record<string, string> {
  const wrap = randomBytes(32).toString('base64');
  const head = generateSigningKey(parseMasterKey(wrap));
  const vars: Record<string, string> = {
    DOMAIN: 'igaro.example.org',
    ACME_EMAIL: 'ops@example.org',
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    APP_DB_PASSWORD: randomBytes(24).toString('hex'),
    WORKER_DB_PASSWORD: randomBytes(24).toString('hex'),
    CONTINUITY_DB_PASSWORD: randomBytes(24).toString('hex'),
    TRUST_PROXY: '2',
    IP_HASH_KEY: randomBytes(32).toString('base64'),
    MASTER_KEY: randomBytes(32).toString('base64'),
    DELIVERY_PAYLOAD_KEY: randomBytes(32).toString('base64'),
    INTERNAL_API_TOKEN: randomBytes(48).toString('base64'),
    AUDIT_HEAD_SIGNING_KEY: head.encryptedPrivateKey,
    AUDIT_HEAD_WRAP_KEY: wrap,
    AUDIT_HEAD_KEY_ID: head.kid,
    AUDIT_HEAD_PUBLIC_KEYS: `${head.kid}:${head.publicKey}`,
    S3_ENDPOINT: 'http://s3:7070',
    S3_BUCKET: 'igaro',
    S3_ACCESS_KEY: 'test-access-key-0123456789',
    S3_SECRET_KEY: 'test-secret-key-0123456789abcdef',
    SMTP_HOST: 'smtp.example.org',
    SMTP_FROM: 'no-reply@example.org',
    SMTP_USER: 'smtp-user',
    SMTP_PASS: 'smtp-pass-0123456789',
    SEED_ADMIN_EMAIL: 'admin@example.org',
    SEED_ADMIN_PASSWORD: 'a-long-test-password',
    ...overrides,
  };
  return vars;
}

const tmp = mkdtempSync(join(tmpdir(), 'igaro-deploy-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('deploy/compose.prod.yml structure', () => {
  const services = Object.entries(compose.services);

  it('only caddy publishes ports, and only 80 and 443', () => {
    const published = services.filter(([, s]) => s.ports && s.ports.length > 0).map(([n]) => n);
    expect(published).toEqual(['caddy']);
    expect(compose.services.caddy!.ports!.map(String).sort()).toEqual(['443:443', '443:443/udp', '80:80']);
    // No raw "ports" sneaking in through `expose` is fine (internal only); host networking is not.
    expect(composeText).not.toMatch(/network_mode:\s*host/);
    expect(composeText).not.toMatch(/privileged:\s*true/);
  });

  it('has every service the plan names', () => {
    expect(Object.keys(compose.services)).toEqual(
      expect.arrayContaining(['postgres', 'api', 'worker', 'web', 'caddy', 's3', 's3-init', 'tools']),
    );
  });

  it('the backend network is internal; only web is on the edge with caddy', () => {
    expect(compose.networks.backend?.internal).toBe(true);
    const names = (s: Service) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {}));
    const onEdge = services.filter(([, s]) => names(s).includes('edge')).map(([n]) => n).sort();
    expect(onEdge).toEqual(['caddy', 'web']);
    expect(names(compose.services.postgres!)).toEqual(['backend']);
    expect(names(compose.services.s3!)).toEqual(['backend']);
    // api and worker share exactly one network, so the worker always reaches the api from its fixed backend address.
    const shared = names(compose.services.api!).filter((n) => names(compose.services.worker!).includes(n));
    expect(shared).toEqual(['backend']);
  });

  it('api and worker use the restricted roles and never see the owner credentials', () => {
    const api = compose.services.api!.environment!;
    const worker = compose.services.worker!.environment!;
    expect(api.APP_DATABASE_URL).toMatch(/^postgresql:\/\/igaro_app:/);
    expect(worker.WORKER_DATABASE_URL).toMatch(/^postgresql:\/\/igaro_worker:/);
    for (const env of [api, worker]) {
      expect(Object.keys(env)).not.toContain('DATABASE_URL');
      expect(JSON.stringify(env)).not.toContain('POSTGRES_PASSWORD');
      expect(JSON.stringify(env)).not.toContain('POSTGRES_USER');
    }
    expect(Object.keys(api)).not.toContain('WORKER_DATABASE_URL');
    expect(Object.keys(worker)).not.toContain('APP_DATABASE_URL');
    // The worker never reads MASTER_KEY (ADR 0019); web gets no secret at all.
    expect(Object.keys(worker)).not.toContain('MASTER_KEY');
    const web = Object.keys(compose.services.web!.environment!);
    expect(web.filter((k) => /KEY|TOKEN|PASSWORD|SECRET|DATABASE/.test(k))).toEqual([]);
    // Only the one-shot tools service holds the owner URL, and it is not started by `up`.
    expect(Object.keys(compose.services.tools!.environment!)).toContain('DATABASE_URL');
    expect(compose.services.tools!.profiles).toEqual(['tools']);
    const withOwner = services.filter(([, s]) => Object.keys(s.environment ?? {}).includes('DATABASE_URL')).map(([n]) => n);
    expect(withOwner).toEqual(['tools']);
  });

  it('only the worker gets the igaro_continuity login URL (T-135), resolved with the filled values', () => {
    const vars = filledVars();
    const holders = services.filter(([, s]) => JSON.stringify(s.environment ?? {}).includes('CONTINUITY_DATABASE_URL')).map(([n]) => n);
    expect(holders).toEqual(['worker']);
    const url = serviceEnv('worker', vars).CONTINUITY_DATABASE_URL!;
    expect(url).toBe(`postgresql://igaro_continuity:${vars.CONTINUITY_DB_PASSWORD}@postgres:5432/igaro`);
    expect(url).not.toBe(serviceEnv('worker', vars).WORKER_DATABASE_URL);
    for (const [name, s] of services) {
      if (name !== 'worker') expect(JSON.stringify(s.environment ?? {})).not.toContain('CONTINUITY_DB_PASSWORD');
    }
  });

  it('production flags are fixed in the file, not left to the operator', () => {
    const api = compose.services.api!.environment!;
    expect(api.NODE_ENV).toBe('production');
    expect(api.COOKIE_SECURE).toBe('true');
    expect(api.PGBOSS_SCHEMA_MODE).toBe('external');
    expect(api.INTERNAL_ALLOWED_CIDRS).toBe('172.29.57.20/32');
    expect(composeText).toContain('ipv4_address: 172.29.57.20');
    expect(compose.services.worker!.environment!.NODE_ENV).toBe('production');
    expect(compose.services.worker!.environment!).not.toHaveProperty('CHROME_NO_SANDBOX');
  });

  it('every variable the file requires is documented in the env example', () => {
    const referenced = new Set([...composeText.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!));
    const required = [...composeText.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]!);
    for (const name of required) expect(example, name).toHaveProperty(name);
    // Anything with neither a default nor an example entry would silently be empty.
    for (const name of referenced) {
      const hasDefault = new RegExp(`\\$\\{${name}:-`).test(composeText);
      expect(name in example || hasDefault, name).toBe(true);
    }
  });

  it('validates with `docker compose config` when docker is available', () => {
    const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
    if (probe.status !== 0) return; // docker is not installed here: the structural checks above still ran
    const file = join(tmp, 'filled.env');
    writeFileSync(file, Object.entries(filledVars()).map(([k, v]) => `${k}=${v}`).join('\n'), { mode: 0o600 });
    const ok = spawnSync('docker', ['compose', '-f', COMPOSE, '--env-file', file, 'config', '-q'], { encoding: 'utf8' });
    expect(ok.status, ok.stderr).toBe(0);
    const empty = join(tmp, 'empty.env');
    writeFileSync(empty, 'LOG_LEVEL=info\n', { mode: 0o600 });
    const bad = spawnSync('docker', ['compose', '-f', COMPOSE, '--env-file', empty, 'config', '-q'], { encoding: 'utf8' });
    expect(bad.status).not.toBe(0);
  });
});

describe('deploy/.env.production.example', () => {
  it('holds placeholders only: every secret-like value is CHANGE_ME', () => {
    for (const [name, value] of Object.entries(example)) {
      if (/KEY|PASSWORD|TOKEN|SECRET|PASS$/.test(name) && !/^(S3_FORCE_PATH_STYLE|AUDIT_HEAD_KEY_ID)$/.test(name)) {
        expect(value, name).toBe('CHANGE_ME');
      }
    }
    expect(example.MASTER_KEY).toBe('CHANGE_ME');
    expect(example.TRUST_PROXY).toBe('2');
  });

  it('every site-specific value is a placeholder, so an untouched copy cannot be deployed', () => {
    for (const name of ['DOMAIN', 'ACME_EMAIL', 'SMTP_HOST', 'SMTP_FROM', 'SEED_ADMIN_EMAIL', 'AUDIT_HEAD_PUBLIC_KEYS']) {
      expect(example[name], name).toBe('CHANGE_ME');
    }
  });
});

describe('production config refuses to start on a placeholder', () => {
  it('accepts exactly what the compose file hands to the api and the worker when everything is filled in', () => {
    const vars = filledVars();
    expect(() => loadConfig(serviceEnv('api', vars))).not.toThrow();
    expect(() => loadWorkerConfig(serviceEnv('worker', vars))).not.toThrow();
    const c = loadConfig(serviceEnv('api', vars));
    expect(c.trustProxy).toBe(2);
    expect(c.accountMail).toMatchObject({ driver: 'pgboss', schemaMode: 'external' });
    const w = loadWorkerConfig(serviceEnv('worker', vars));
    expect(w.auditHead).toBeDefined();
    expect(w.cardRender).toBeDefined();
    expect(w.importBatch).toBeDefined();
    expect(w.holderDelivery).toBeDefined();
  });

  it('also accepts an external https S3 endpoint', () => {
    const vars = filledVars({ S3_ENDPOINT: 'https://s3.eu-west-1.amazonaws.com', S3_FORCE_PATH_STYLE: 'false' });
    expect(() => loadConfig(serviceEnv('api', vars))).not.toThrow();
    expect(() => loadWorkerConfig(serviceEnv('worker', vars))).not.toThrow();
  });

  // Every variable the operator fills in, set back to the shipped placeholder one at a time.
  const vars0 = filledVars();
  const reaches = (name: string) =>
    ['api', 'worker'].some((svc) => composeText.includes('${' + name) && JSON.stringify(compose.services[svc]!.environment).includes('${' + name));
  for (const name of Object.keys(vars0).filter(reaches)) {
    it(`${name}=CHANGE_ME stops the service(s) that read it`, () => {
      const vars = filledVars({ [name]: 'CHANGE_ME' });
      for (const [svc, load] of [
        ['api', loadConfig],
        ['worker', loadWorkerConfig],
      ] as const) {
        if (!JSON.stringify(compose.services[svc]!.environment).includes('${' + name)) continue;
        expect(() => load(serviceEnv(svc, vars)), `${svc} ${name}`).toThrow(/placeholder/);
      }
    });
  }

  it('the shipped example, resolved through the compose file, starts neither service', () => {
    // Fill the example's defaults in, leave every CHANGE_ME: this is what an operator who forgot everything would run.
    const vars = { ...example };
    expect(() => loadConfig(serviceEnv('api', vars))).toThrow(ConfigError);
    expect(() => loadWorkerConfig(serviceEnv('worker', vars))).toThrow(/placeholder/);
  });

  it('checks EVERY variable, including ones the process would not otherwise read, and names only the variable', () => {
    const good = serviceEnv('api', filledVars());
    expect(() => assertNoPlaceholders(good)).not.toThrow();
    const err = (() => {
      try {
        loadConfig({ ...good, SOME_FUTURE_SETTING: 'please CHANGE_ME' });
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    expect(err?.message).toMatch(/^SOME_FUTURE_SETTING still holds a placeholder/);
    expect(err?.message).not.toContain('please');
    for (const marker of ['CHANGE_ME', 'change-me', 'REPLACE_ME', 'replaceme']) {
      expect(() => loadConfig({ ...good, LOG_LEVEL: marker })).toThrow(/LOG_LEVEL still holds a placeholder/);
    }
  });

  it('is production-only: development keeps working with sample values', () => {
    const good = serviceEnv('api', filledVars());
    expect(() => loadConfig({ ...good, NODE_ENV: 'development', SOME_VAR: 'CHANGE_ME' })).not.toThrow();
    expect(() => loadWorkerConfig({ ...serviceEnv('worker', filledVars()), NODE_ENV: 'development', SOME_VAR: 'CHANGE_ME' })).not.toThrow();
  });
});

describe('plain http in production (private network opt-in)', () => {
  const u = (s: string) => new URL(s);
  it('needs the explicit opt-in and a loopback or single-label host', () => {
    const on = { PRIVATE_NETWORK_HTTP: 'true' };
    expect(isPrivateHttpAllowed(on, u('http://s3:7070'))).toBe(true);
    expect(isPrivateHttpAllowed(on, u('http://api:4000/api/v1'))).toBe(true);
    expect(isPrivateHttpAllowed(on, u('http://127.0.0.1:9000'))).toBe(true);
    expect(isPrivateHttpAllowed({}, u('http://s3:7070'))).toBe(false);
    expect(isPrivateHttpAllowed({ PRIVATE_NETWORK_HTTP: '1' }, u('http://s3:7070'))).toBe(false);
    for (const host of ['http://s3.example.org', 'http://10.0.0.5', 'http://169.254.169.254', 'http://evil.com:80', 'http://[2001:db8::1]']) {
      expect(isPrivateHttpAllowed(on, u(host)), host).toBe(false);
    }
    expect(isPrivateHttpAllowed(on, u('https://s3.example.org'))).toBe(false);
  });

  it('API and worker still refuse http to a public host in production, with or without the opt-in', () => {
    const vars = filledVars({ S3_ENDPOINT: 'http://s3.example.org' });
    expect(() => loadConfig(serviceEnv('api', vars))).toThrow(/https/);
    expect(() => loadWorkerConfig(serviceEnv('worker', vars))).toThrow(/https/);
    const noOptIn = { ...serviceEnv('worker', filledVars()), PRIVATE_NETWORK_HTTP: 'false' };
    expect(() => loadWorkerConfig(noOptIn)).toThrow(/https/);
    const publicApi = { ...serviceEnv('worker', filledVars()), INTERNAL_API_URL: 'http://api.example.org/api/v1' };
    expect(() => loadWorkerConfig(publicApi)).toThrow(/INTERNAL_API_URL must be https/);
  });
});

describe('deploy/lib.sh preflight (the scripts refuse to run on an unfilled env file)', () => {
  const bash = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0 && process.platform !== 'win32';
  const run = (file: string) =>
    spawnSync('bash', ['-c', `. "${join(DEPLOY, 'lib.sh')}"; preflight_env`], {
      encoding: 'utf8',
      env: { ...process.env, IGARO_ENV_FILE: file },
    });

  it.skipIf(!bash)('rejects the untouched example and names the variables, not values', () => {
    const f = join(tmp, 'untouched.env');
    writeFileSync(f, readFileSync(EXAMPLE), { mode: 0o600 });
    const r = run(f);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/placeholders \(CHANGE_ME\) in: .*MASTER_KEY/);
  });

  it.skipIf(!bash)('rejects one leftover placeholder, a weak password and a loose file mode', () => {
    const lines = (o: Record<string, string>) => Object.entries(filledVars(o)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    const one = join(tmp, 'one.env');
    writeFileSync(one, lines({ SMTP_HOST: 'CHANGE_ME' }), { mode: 0o600 });
    expect(run(one).stderr).toMatch(/SMTP_HOST/);
    const weak = join(tmp, 'weak.env');
    writeFileSync(weak, lines({ APP_DB_PASSWORD: 'short' }), { mode: 0o600 });
    expect(run(weak).stderr).toMatch(/APP_DB_PASSWORD must be/);
    const loose = join(tmp, 'loose.env');
    writeFileSync(loose, lines({}), { mode: 0o644 });
    expect(run(loose).stderr).toMatch(/chmod 600/);
  });

  it.skipIf(!bash)('CONTINUITY_DB_PASSWORD: names the new variable when missing, refuses short and reused values (T-135)', () => {
    const lines = (o: Record<string, string>, drop?: string) =>
      Object.entries(filledVars(o)).filter(([k]) => k !== drop).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    const missing = join(tmp, 'cont-missing.env');
    writeFileSync(missing, lines({}, 'CONTINUITY_DB_PASSWORD'), { mode: 0o600 });
    const m = run(missing);
    expect(m.status).not.toBe(0);
    expect(m.stderr).toMatch(/CONTINUITY_DB_PASSWORD is missing/);
    const short = join(tmp, 'cont-short.env');
    writeFileSync(short, lines({ CONTINUITY_DB_PASSWORD: 'short' }), { mode: 0o600 });
    expect(run(short).stderr).toMatch(/CONTINUITY_DB_PASSWORD must be/);
    const same = randomBytes(24).toString('hex');
    const reusedWorker = join(tmp, 'cont-reuse-worker.env');
    writeFileSync(reusedWorker, lines({ WORKER_DB_PASSWORD: same, CONTINUITY_DB_PASSWORD: same }), { mode: 0o600 });
    expect(run(reusedWorker).stderr).toMatch(/CONTINUITY_DB_PASSWORD must differ/);
    const reusedApp = join(tmp, 'cont-reuse-app.env');
    writeFileSync(reusedApp, lines({ APP_DB_PASSWORD: same, CONTINUITY_DB_PASSWORD: same }), { mode: 0o600 });
    expect(run(reusedApp).stderr).toMatch(/CONTINUITY_DB_PASSWORD must differ/);
    // No password value appears in any message.
    for (const r of [m, run(short), run(reusedWorker)]) expect(r.stderr).not.toContain(same);
  });

  it.skipIf(!bash)('update.sh stops on the missing variable before it builds or migrates anything (T-135)', () => {
    const f = join(tmp, 'update-missing.env');
    writeFileSync(f, Object.entries(filledVars()).filter(([k]) => k !== 'CONTINUITY_DB_PASSWORD').map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
    // A fake `docker` that records any call: preflight must stop the script before it is used for anything but the version probe.
    const bin = join(tmp, 'fakebin');
    mkdirSync(bin, { recursive: true });
    const log = join(tmp, 'docker-calls.log');
    writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash\necho "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    const r = spawnSync('bash', [join(DEPLOY, 'update.sh')], { encoding: 'utf8', env: { ...process.env, IGARO_ENV_FILE: f, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/CONTINUITY_DB_PASSWORD is missing/);
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    expect(calls).not.toMatch(/build|up|run|exec/);
  });

  it.skipIf(!bash)('accepts a fully filled file', () => {
    const f = join(tmp, 'filled.env');
    writeFileSync(f, Object.entries(filledVars()).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
    const r = run(f);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
