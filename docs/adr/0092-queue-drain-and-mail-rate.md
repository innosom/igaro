# ADR 0092: Drain email and card queues without idle waits; configurable send rate; bulk behind interactive

Status: Accepted (T-144 part 4; recommended option taken under the owner's standing permission).
Touches ADR 0028 (card.render), ADR 0030 (email.deliver), ADR 0034 (import), ADR 0057 (bulk holders).

## Context
`email.deliver` and `card.render` were registered with `batchSize: 1`. pg-boss sleeps one polling interval (2 s) after every
fetch at that batch size, so 500 imported holders waited about 17 minutes for mail and cards. Invites and password resets are on
their own queue (`account.mail`), but a single issued credential shared `email.deliver` and `card.render` with the import, so it
waited behind it.

## Decisions
1. **Batches, burst, per-job settlement.** Both queues use `batchSize` 5 (email) and 3 (render), `burstWhenBatchFull: true` and
   `perJobResults: true` (`apps/worker/src/drain.ts`). While a fetch comes back full, pg-boss fetches again at once; a short or
   empty fetch returns to the 2 s poll, so an idle worker costs nothing extra. Jobs in a batch run one after another in fetch order.
   Renders stay one at a time (each starts a browser).
2. **At-most-once and retries are unchanged.** With the old "throw to fail" style a batch is failed as a whole, which would retry
   (re-send) the neighbours that already succeeded. `settleEach` instead settles every job on its own: a failure fails and retries
   only that job, with the same queue options (retry limit 5, 30 s exponential backoff, 'short' policy and singleton key per
   credential). A malformed payload is still dropped (completed). The stored failure output is the error class only. The job
   `expireInSeconds` (120 s and 300 s) comfortably covers a batch (5 mails at the default rate take about 2.5 s).
3. **Send rate.** `MAIL_SEND_RATE_PER_SECOND` (worker env; `config.ts`, `.env.example`), default **2**, accepted range 0.1 to 50,
   anything else stops startup naming the variable. One in-process limiter paces both `account.mail` and `email.deliver` (one mail
   provider, one limit); slots are reserved in call order and no credit builds up while idle. 500 emails take about 4 minutes at
   the default (down from 17). The default is deliberately conservative for Resend and SES accounts that are new or in sandbox;
   the owner raises it to the provider's real limit. With several worker processes the limit applies per process.
4. **Bulk work queues behind interactive work, using priority, not new queues.** The API marks card and email jobs from the CSV
   import and from bulk issue / bulk new links with `bulk: true`; the producers send those with pg-boss `priority: -10`
   (interactive jobs keep the default 0). pg-boss fetches higher priority first, then oldest first, so a single issued credential
   overtakes the backlog and waits for at most the batch in flight (a few seconds). The flag is job metadata only: the job data
   (ids, or the sealed blob) is unchanged. Invites and resets stay on `account.mail`, which a bulk run never writes to.
   Separate queues were rejected: each would need provisioning (`pnpm db:pgboss`), API grants and a rename of existing queued jobs,
   for no ordering benefit over priority.
5. **Rollout.** No schema or grant change: `priority` is an ordinary column of the job table the API role already inserts into.
   Jobs already queued (priority 0) keep working. API and worker can be deployed in either order.

## Consequences
- Strict priority can starve bulk jobs while interactive jobs keep arriving without pause; at issuance rates this is not a concern.
- Rate is per worker process, not global. If several workers are ever run, divide the setting.
- Tests: `apps/worker/src/drain.test.ts` (limiter, per-job settlement, config, priority at the producer) and
  `apps/worker/src/drain.integration.test.ts` (real pg-boss; skipped without `DATABASE_URL`).
