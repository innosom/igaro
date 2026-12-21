// Owner-side provisioning of the pg-boss schema with least-privilege grants (T-051, ADR 0038).
//
// Why: pg-boss keeps jobs outside RLS. The API role must be able to ENQUEUE and nothing else, so a SQL injection in the
// API cannot read, alter or delete pending jobs (threat-model row 16). The worker role runs the queue (full rights in
// this schema only). The schema is created by the OWNER (DATABASE_URL, the migrator), never by the runtime roles.
//
// What it does, all idempotent:
//   1. CREATE SCHEMA, REVOKE from PUBLIC, USAGE for both roles, CREATE for the worker, default privileges for the worker.
//   2. Install or upgrade pg-boss (its own DDL and migrations) as the owner, and create every queue with the shared options.
//   3. Worker: ALL on every table, EXECUTE on every function.
//      API (igaro_app): SELECT on version and queue, INSERT on job and its partitions plus SELECT of the id and
//      start_after columns only (INSERT ... RETURNING needs it), EXECUTE on job_now(). Nothing else: the job data
//      (sealed or not) cannot be read; no UPDATE, DELETE or TRUNCATE.
// Re-run it after a pg-boss upgrade (the owner applies pg-boss migrations; runtime roles use PGBOSS_SCHEMA_MODE=external).
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { ACCOUNT_MAIL_QUEUE } from './account-mail-job.js';
import { ACCOUNT_MAIL_QUEUE_OPTIONS } from './account-mail-producer.js';
import { CARD_RENDER_QUEUE, CARD_RENDER_QUEUE_OPTIONS } from './card-render-job.js';
import { HOLDER_DELIVERY_QUEUE, HOLDER_DELIVERY_QUEUE_OPTIONS } from './holder-delivery-job.js';
import { IMPORT_BATCH_QUEUE, IMPORT_BATCH_QUEUE_OPTIONS } from './import-batch-job.js';
import { HOLDER_BULK_ISSUE_QUEUE, HOLDER_BULK_NEW_LINKS_QUEUE, HOLDER_BULK_QUEUE_OPTIONS } from './holder-bulk-job.js';
import { ERASURE_CLEANUP_QUEUE, ERASURE_CLEANUP_QUEUE_OPTIONS } from './erasure-cleanup-job.js';
import { INSTITUTION_EXPORT_QUEUE, INSTITUTION_EXPORT_QUEUE_OPTIONS } from './institution-export-job.js';
import { CONTINUITY_SNAPSHOT_QUEUE, CONTINUITY_SNAPSHOT_QUEUE_OPTIONS } from './continuity-snapshot-job.js';
import { OPS_ALERT_QUEUE, OPS_ALERT_QUEUE_OPTIONS } from './ops-alert-job.js';
import { DESIGN_ASSET_QUEUE, DESIGN_ASSET_QUEUE_OPTIONS } from './design-asset-job.js';
import { CARD_PREVIEW_QUEUE, CARD_PREVIEW_QUEUE_OPTIONS, CARD_RERENDER_QUEUE, CARD_RERENDER_QUEUE_OPTIONS } from './card-design-job.js';

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const q = (ident: string): string => `"${ident}"`;

/** Every queue any process may send to. Created here so the API role never needs to create one. */
export const PGBOSS_QUEUES: readonly { name: string; options: object }[] = [
  { name: ACCOUNT_MAIL_QUEUE, options: ACCOUNT_MAIL_QUEUE_OPTIONS },
  { name: CARD_RENDER_QUEUE, options: CARD_RENDER_QUEUE_OPTIONS },
  { name: IMPORT_BATCH_QUEUE, options: IMPORT_BATCH_QUEUE_OPTIONS },
  { name: HOLDER_DELIVERY_QUEUE, options: HOLDER_DELIVERY_QUEUE_OPTIONS },
  { name: HOLDER_BULK_ISSUE_QUEUE, options: HOLDER_BULK_QUEUE_OPTIONS },
  { name: HOLDER_BULK_NEW_LINKS_QUEUE, options: HOLDER_BULK_QUEUE_OPTIONS },
  { name: OPS_ALERT_QUEUE, options: OPS_ALERT_QUEUE_OPTIONS },
  { name: DESIGN_ASSET_QUEUE, options: DESIGN_ASSET_QUEUE_OPTIONS },
  { name: CARD_RERENDER_QUEUE, options: CARD_RERENDER_QUEUE_OPTIONS },
  { name: CARD_PREVIEW_QUEUE, options: CARD_PREVIEW_QUEUE_OPTIONS },
  { name: ERASURE_CLEANUP_QUEUE, options: ERASURE_CLEANUP_QUEUE_OPTIONS },
  { name: CONTINUITY_SNAPSHOT_QUEUE, options: CONTINUITY_SNAPSHOT_QUEUE_OPTIONS },
  { name: INSTITUTION_EXPORT_QUEUE, options: INSTITUTION_EXPORT_QUEUE_OPTIONS },
];

export interface PgbossSetupOptions {
  /** Owner / migrator connection (DATABASE_URL). Never a runtime role. */
  ownerUrl: string;
  schema?: string;
  workerRole?: string;
  apiRole?: string;
}

/** Statements that run BEFORE pg-boss creates its tables. The `pgboss` instance of this is also in a db migration. */
export function skeletonSql(schema: string, workerRole: string, apiRole: string): string[] {
  const s = q(schema);
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `REVOKE ALL ON SCHEMA ${s} FROM PUBLIC`,
    `GRANT USAGE ON SCHEMA ${s} TO ${q(workerRole)}, ${q(apiRole)}`,
    `GRANT CREATE ON SCHEMA ${s} TO ${q(workerRole)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT ALL ON TABLES TO ${q(workerRole)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT ALL ON SEQUENCES TO ${q(workerRole)}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT EXECUTE ON FUNCTIONS TO ${q(workerRole)}`,
  ];
}

/** Statements that run AFTER pg-boss has created its tables and functions. */
export function grantSql(schema: string, workerRole: string, apiRole: string): string[] {
  const s = q(schema);
  const w = q(workerRole);
  const a = q(apiRole);
  return [
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${s} FROM PUBLIC, ${a}`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${s} FROM PUBLIC, ${a}`,
    `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} FROM PUBLIC, ${a}`,
    `GRANT ALL ON ALL TABLES IN SCHEMA ${s} TO ${w}`,
    `GRANT ALL ON ALL SEQUENCES IN SCHEMA ${s} TO ${w}`,
    `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${w}`,
    // Enqueue only.
    `GRANT SELECT ON ${s}.version, ${s}.queue TO ${a}`,
    // INSERT ... RETURNING id needs SELECT on the returned columns; nothing else of a job is readable (not data,
    // output, singleton_key or any other column).
    `GRANT INSERT, SELECT (id, start_after) ON ${s}.job TO ${a}`,
    `GRANT EXECUTE ON FUNCTION ${s}.job_now() TO ${a}`,
  ];
}

/**
 * Security review H1 (T-122, ADR 0079): the API role may INSERT into the job table for any queue, so without a guard it could
 * enqueue a continuity.snapshot job. Only an operator command, which runs as the worker login, may. A BEFORE INSERT row trigger
 * (cloned to every partition, present and future) refuses the queue unless the connected role is a member of the worker role,
 * a superuser, or the table owner. The API role owns nothing and cannot alter or drop the trigger or function. Idempotent;
 * runs as the owner after the grants.
 */
export function continuityGuardSql(schema: string, workerRole: string): string[] {
  const s = q(schema);
  return [
    `CREATE OR REPLACE FUNCTION ${s}.igaro_guard_continuity_enqueue() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  -- A dead-letter copy of a continuity.snapshot job would be written by the supervisor (the worker login) and so pass the
  -- role check: nobody may create a continuity.snapshot row that claims a source queue (re-review H-1).
  IF NEW.name = 'continuity.snapshot' AND NEW.source_name IS NOT NULL THEN
    RAISE EXCEPTION 'continuity.snapshot jobs cannot be dead-letter copies' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.name = 'continuity.snapshot' OR NEW.dead_letter = 'continuity.snapshot' OR NEW.source_name IS NOT NULL)
     AND NOT pg_has_role(current_user, '${workerRole}', 'member')
     AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper)
     AND current_user::text <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
    -- Not only the queue itself: also a job in another queue that would fail into continuity.snapshot as its dead-letter
    -- queue, and any row claiming to be a dead-letter copy (only the supervisor writes those).
    RAISE EXCEPTION 'continuity.snapshot jobs can only be enqueued by the operator command' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$f$`,
    `REVOKE ALL ON FUNCTION ${s}.igaro_guard_continuity_enqueue() FROM PUBLIC`,
    `DROP TRIGGER IF EXISTS igaro_guard_continuity_enqueue_trg ON ${s}.job`,
    `CREATE TRIGGER igaro_guard_continuity_enqueue_trg BEFORE INSERT ON ${s}.job
       FOR EACH ROW EXECUTE FUNCTION ${s}.igaro_guard_continuity_enqueue()`,
  ];
}

/** INSERT on every partition of the job table (the default one, and any per-queue partition that exists). */
const PARTITION_GRANT = (schema: string, apiRole: string): string => `
DO $do$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS tbl FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = to_regclass('${q(schema)}.job')
  LOOP
    EXECUTE format('GRANT INSERT, SELECT (id, start_after) ON %s TO ${q(apiRole)}', r.tbl);
  END LOOP;
END
$do$`;

/**
 * T-053 (ADR 0039): fail closed unless the schema and every relation in it belong to the connecting owner. A schema
 * pre-created by a runtime role (igaro_app) would let that role grant itself SELECT on job data. Fail, never ALTER OWNER:
 * the operator should look at how a runtime role came to own it.
 */
export async function assertOwnedByMigrator(client: pg.Client, schema: string, alsoAllowed: string[] = []): Promise<void> {
  const ns = await client.query<{ owner: string; me: string }>(
    `SELECT pg_get_userbyid(nspowner) AS owner, current_user::text AS me FROM pg_namespace WHERE nspname = $1`,
    [schema],
  );
  const row = ns.rows[0];
  if (row && row.owner !== row.me) {
    throw new Error(`pg-boss setup: schema "${schema}" is owned by "${row.owner}", not the migrator; refusing to continue`);
  }
  const rel = await client.query<{ relname: string; owner: string }>(
    `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
        AND pg_get_userbyid(c.relowner) <> current_user::text
        AND NOT (pg_get_userbyid(c.relowner) = ANY($2::text[]))`,
    [schema, alsoAllowed],
  );
  if (rel.rows.length > 0) {
    const names = rel.rows.map((r) => `${r.relname} (${r.owner})`).join(', ');
    throw new Error(`pg-boss setup: relations in "${schema}" not owned by the migrator: ${names}; refusing to continue`);
  }
}

export async function setupPgbossSchema(opts: PgbossSetupOptions): Promise<void> {
  const schema = opts.schema ?? 'pgboss';
  const workerRole = opts.workerRole ?? 'igaro_worker';
  const apiRole = opts.apiRole ?? 'igaro_app';
  for (const [name, v] of [['schema', schema], ['worker role', workerRole], ['API role', apiRole]] as const) {
    if (!IDENT.test(v)) throw new Error(`pg-boss setup: ${name} must be a simple lower-case identifier`);
  }
  const client = new pg.Client({ connectionString: opts.ownerUrl });
  await client.connect();
  try {
    // One connection throughout: default privileges apply to objects created by the role that set them.
    // Worker-created stats partitions are expected (ADR 0038 limit b); anything else not owned by us is refused.
    await assertOwnedByMigrator(client, schema, [workerRole]);
    for (const stmt of skeletonSql(schema, workerRole, apiRole)) await client.query(stmt);
  } finally {
    await client.end();
  }

  // pg-boss installs or migrates its own objects (as the owner) and the queues get created once, here.
  const boss = new PgBoss({
    connectionString: opts.ownerUrl,
    schema,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
  });
  boss.on('error', () => undefined);
  try {
    await boss.start();
    for (const queue of PGBOSS_QUEUES) await boss.createQueue(queue.name, queue.options);
  } finally {
    await boss.stop({ graceful: true, timeout: 5000 });
  }

  const after = new pg.Client({ connectionString: opts.ownerUrl });
  await after.connect();
  try {
    await assertOwnedByMigrator(after, schema, [workerRole]);
    for (const stmt of grantSql(schema, workerRole, apiRole)) await after.query(stmt);
    await after.query(PARTITION_GRANT(schema, apiRole));
    for (const stmt of continuityGuardSql(schema, workerRole)) await after.query(stmt);
  } finally {
    await after.end();
  }
}
