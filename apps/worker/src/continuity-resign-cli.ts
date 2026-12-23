// The `--resign` mode of `continuity-snapshot-cli.js` (T-132, ADR 0085 decision 3). Reads WORKER_DATABASE_URL (the igaro_worker
// login, read-only use), AUDIT_HEAD_SIGNING_KEY / AUDIT_HEAD_KEY_ID / AUDIT_HEAD_WRAP_KEY (the NEW platform key) and S3_*.
// Prints slugs, outcomes, refusal codes and snapshot ids only: never a key, a signature, a URL or a connection string.
// Optional AUDIT_HEAD_KEYS_META (same JSON as the API): a COMPROMISED current key is refused.
// Exit codes: 0 done, 1 refused, not proven or failed, 2 usage.
import pg from 'pg';
import { headSignerFromEnvelope } from './audit-head.js';
import { S3WorkerStorage } from './card-storage.js';
import { ConfigError, parseAuditHead, parseCompromisedHeadKids, parseS3 } from './config.js';
import { createLogger } from './logger.js';
import { parseResignArgs, resignFinalSnapshots, ResignUsageError, RESIGN_USAGE } from './continuity-resign.js';

export async function runResignCli(argv: readonly string[], env: Record<string, string | undefined>): Promise<number> {
  let args;
  try {
    args = parseResignArgs(argv);
  } catch (err) {
    console.error(`continuity-snapshot: ${err instanceof ResignUsageError ? err.message : 'invalid arguments'}\n\n${RESIGN_USAGE}`);
    return 2;
  }
  const url = env.WORKER_DATABASE_URL;
  if (!url) {
    console.error('continuity-snapshot: WORKER_DATABASE_URL (the igaro_worker login) is required');
    return 1;
  }
  let head;
  let s3;
  let compromisedKids: ReadonlySet<string>;
  try {
    compromisedKids = parseCompromisedHeadKids(env.AUDIT_HEAD_KEYS_META);
    const nodeEnv = env.NODE_ENV ?? 'development';
    head = parseAuditHead(env, nodeEnv);
    s3 = parseS3(env, nodeEnv);
  } catch (err) {
    console.error(`continuity-snapshot: ${err instanceof ConfigError ? err.message : 'invalid configuration'}`);
    return 1;
  }
  if (!head) {
    console.error('continuity-snapshot: AUDIT_HEAD_SIGNING_KEY, AUDIT_HEAD_KEY_ID and AUDIT_HEAD_WRAP_KEY (the new platform key) are required');
    return 1;
  }
  if (!s3) {
    console.error('continuity-snapshot: S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY are required');
    return 1;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  let code = 0;
  try {
    const results = await resignFinalSnapshots(
      {
        pool,
        signer: headSignerFromEnvelope(head.keyEnvelope, head.wrapKey, head.kid),
        storage: new S3WorkerStorage(s3),
        logger: createLogger(env.LOG_LEVEL ?? 'info'),
        compromisedKids,
      },
      args,
    );
    for (const r of results) {
      console.log(`${r.slug}: ${r.outcome}${r.refusal ? ` ${r.refusal}` : ''}${r.snapshotId ? ` snapshot=${r.snapshotId}` : ''}`);
      if (r.outcome === 'refused' || r.outcome === 'not_proven') code = 1;
    }
    const refused = results.filter((r) => r.outcome === 'refused').map((r) => r.slug);
    const unproven = results.filter((r) => r.outcome === 'not_proven').map((r) => r.slug);
    if (refused.length > 0) console.error(`continuity-snapshot: refused: ${refused.join(', ')}`);
    if (unproven.length > 0) {
      console.error(`continuity-snapshot: NOT re-signed, no proof of an earlier signature (${unproven.join(', ')}): ${results.find((r) => r.message)?.message ?? ''}`);
    }
    if (results.length === 0) {
      console.error('continuity-snapshot: no institutions');
      code = 1;
    }
  } catch (err) {
    // Error text could echo connection details or object keys: print the class and code only.
    const e = err as { name?: string; code?: string };
    console.error(`continuity-snapshot --resign failed (${e.name ?? 'Error'}${e.code ? ` ${e.code}` : ''})`);
    code = 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
  return code;
}
