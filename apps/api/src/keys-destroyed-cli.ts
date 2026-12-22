// `node apps/api/dist/keys-destroyed-cli.js --institution <slug> --kids <kid>[,<kid>...]`
// Writes the audit entry `institution.keys_destroyed {kids}` (T-123, ADR 0075 D12, ADR 0078 M2). Called by
// `deploy/continuity-snapshot.sh destroy-keys` right after the database function has destroyed the envelopes; it can also be run
// by hand. Reads APP_DATABASE_URL only (the API's own igaro_app login: RLS and the append-only audit grants apply); it never
// loads MASTER_KEY or any other secret. Prints the outcome and kids (public identifiers), never a URL or key material.
// `--compromised <kid> --reason "<text>" --incident <ref>` marks a RETIRED key COMPROMISED after exit (T-131, ADR 0085 decision 2):
// no replacement key, one audit entry; it prints slug, kid, outcome and audit seq only, never the reason.
// Exit codes: 0 recorded or already recorded, 1 refused or failed, 2 usage.
import { Db } from './db.js';
import { KeysDestroyedRefusedError, markCompromisedAfterExit, parseKids, recordKeysDestroyed, retireKeysAtExit } from './keys-destroyed.js';

const USAGE =
  'Usage: keys-destroyed-cli --institution <slug> (--retire-active | --kids <kid>[,<kid>...] | --all-destroyed | --compromised <kid> --reason "<text>" --incident <ref>)';

type Args =
  | { mode: 'compromised'; slug: string; kid: string; reason: string; incident: string }
  | { mode?: undefined; retire: true; slug: string }
  | { mode?: undefined; retire: false; slug: string; kids: string[]; allDestroyed: false }
  | { mode?: undefined; retire: false; slug: string; allDestroyed: true };

function parseArgs(argv: readonly string[]): Args {
  let slug: string | undefined;
  let kids: string | undefined;
  let allDestroyed = false;
  let retire = false;
  let compromised: string | undefined;
  let reason: string | undefined;
  let incident: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all-destroyed') allDestroyed = true;
    else if (a === '--retire-active') retire = true;
    else if (a === '--institution' || a === '--kids' || a === '--compromised' || a === '--reason' || a === '--incident') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      i += 1;
      if (a === '--institution') slug = v;
      else if (a === '--compromised') compromised = v;
      else if (a === '--reason') reason = v;
      else if (a === '--incident') incident = v;
      else kids = v;
    } else throw new Error('unknown option');
  }
  if (slug === undefined) throw new Error('--institution is required');
  if (compromised !== undefined) {
    if (retire || allDestroyed || kids !== undefined) throw new Error('--compromised takes only --reason and --incident');
    if (reason === undefined || incident === undefined) throw new Error('--compromised needs --reason and --incident');
    return { mode: 'compromised', slug, kid: compromised, reason, incident };
  }
  if (reason !== undefined || incident !== undefined) throw new Error('--reason and --incident only go with --compromised');
  if (retire) {
    if (allDestroyed || kids !== undefined) throw new Error('--retire-active takes no other option');
    return { retire: true, slug };
  }
  if (allDestroyed === (kids !== undefined)) throw new Error('give exactly one of --kids and --all-destroyed');
  return allDestroyed ? { retire: false, slug, allDestroyed: true } : { retire: false, slug, kids: parseKids(kids!), allDestroyed: false };
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`keys-destroyed: ${err instanceof KeysDestroyedRefusedError ? err.code : err instanceof Error ? err.message : 'invalid arguments'}\n${USAGE}`);
  process.exit(2);
}

const url = process.env.APP_DATABASE_URL;
if (!url) {
  console.error('keys-destroyed: APP_DATABASE_URL is required');
  process.exit(1);
}

const db = new Db({ connectionString: url, max: 1 });
let code = 0;
try {
  if (args.mode === 'compromised') {
    const r = await markCompromisedAfterExit(db, args);
    console.log(
      r.changed
        ? `${args.slug}: key ${r.kid} marked COMPROMISED (audit seq ${r.auditSeq})`
        : `${args.slug}: key ${r.kid} already COMPROMISED, nothing written`,
    );
  } else if (args.retire) {
    const r = await retireKeysAtExit(db, { slug: args.slug });
    console.log(
      r.retired
        ? `${args.slug}: institution.keys_retired_at_exit recorded (audit seq ${r.auditSeq}) kids: ${r.kids.join(', ')}`
        : `${args.slug}: no ACTIVE key, nothing written`,
    );
  } else {
    const r = await recordKeysDestroyed(db, args.allDestroyed ? { slug: args.slug, allDestroyed: true } : { slug: args.slug, kids: args.kids });
    console.log(
      r.recorded
        ? `${args.slug}: institution.keys_destroyed recorded (audit seq ${r.auditSeq}) kids: ${r.kids.join(', ')}`
        : `${args.slug}: already recorded, nothing written (kids: ${r.kids.join(', ')})`,
    );
  }
} catch (err) {
  // Fixed codes only: error text could echo connection details.
  const e = err as { name?: string; code?: string };
  console.error(`keys-destroyed: refused or failed (${err instanceof KeysDestroyedRefusedError ? err.code : `${e.name ?? 'Error'}${e.code ? ` ${e.code}` : ''}`})`);
  code = 1;
} finally {
  await db.close().catch(() => undefined);
}
process.exit(code);
