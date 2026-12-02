// card.rerender_scope (T-077, ADR 0052 (c) "Existing cards"). Fan-out: pages through the ACTIVE, unexpired credentials of
// one scope (an institution, optionally one kind, optionally one credential type) inside one tenant's RLS scope and
// enqueues one `card.render` per credential with the existing singleton key `card.render:<credentialId>`, so repeated
// publishes collapse and a card is never queued twice. It renders nothing itself and never reads a token or holder data:
// only credential ids leave this job.
//
// For a kind-wide scope (publish or revert of the kind design) the credentials of a type that has its OWN published design
// are skipped: that design is unchanged. A theme change (kind null) re-renders everything, since the theme reaches every
// design. Idempotent and safe to retry: a retry re-enqueues the same keys.
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { inTenantScope } from './card-render.js';
import { enqueueCardRender, type CardRenderSender } from './card-render-job.js';
import { parseCardRerenderJobData } from './card-design-job.js';

export interface CardRerenderDeps {
  pool: Pool;
  /** A pg-boss like sender (the worker's own boss). */
  sender: CardRenderSender;
  logger: Logger;
  /** Credentials read per page (default 500). */
  pageSize?: number;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as igaro_worker. */
  assumeRole?: string;
}

export interface CardRerenderResult {
  /** card.render jobs created. */
  enqueued: number;
  /** Credentials whose render was already queued (collapsed by the singleton key). */
  alreadyQueued: number;
}

const NIL = '00000000-0000-0000-0000-000000000000';

export async function runCardRerender(deps: CardRerenderDeps, data: unknown): Promise<CardRerenderResult> {
  const job = parseCardRerenderJobData(data);
  const limit = Math.min(Math.max(deps.pageSize ?? 500, 1), 1000);
  const result: CardRerenderResult = { enqueued: 0, alreadyQueued: 0 };
  let after = NIL;
  for (;;) {
    const ids = await inTenantScope(deps, job.institutionId, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT c.id
           FROM credentials c
           JOIN credential_types t ON t.institution_id = c.institution_id AND t.id = c.type_id
          WHERE c.institution_id = $1
            AND c.status = 'ACTIVE'
            AND (c.expires_at IS NULL OR c.expires_at > now())
            AND ($2::credential_kind IS NULL OR t.kind = $2::credential_kind)
            AND ($3::uuid IS NULL OR c.type_id = $3::uuid)
            AND ($2::credential_kind IS NULL OR $3::uuid IS NOT NULL OR NOT EXISTS (
                  SELECT 1 FROM card_designs d
                   WHERE d.institution_id = c.institution_id AND d.kind = t.kind
                     AND d.credential_type_id = c.type_id AND d.status = 'PUBLISHED'))
            AND c.id > $4::uuid
          ORDER BY c.id
          LIMIT $5`,
        [job.institutionId, job.kind, job.credentialTypeId, after, limit],
      );
      return r.rows.map((x) => x.id);
    });
    for (const credentialId of ids) {
      const queued = await enqueueCardRender(deps.sender, { institutionId: job.institutionId, credentialId });
      if (queued) result.enqueued += 1;
      else result.alreadyQueued += 1;
    }
    if (ids.length < limit) break;
    after = ids[ids.length - 1]!;
  }
  deps.logger.info(
    { institutionId: job.institutionId, kind: job.kind, typeScoped: job.credentialTypeId !== null, ...result },
    'card re-render fan-out done',
  );
  return result;
}
