# ADR 0047: Ops alert emails and the readiness endpoint (T-065)

Status: accepted

## Context
Integrity failures were only a structured error log line (ADR 0022, 0029). On a one-server deployment nobody reads logs
continuously, so a tampered credential or a stuck job could go unnoticed. An uptime monitor also needs more than a liveness probe.

## Decision
1. **Alerts.** A new pg-boss queue `ops.alert` carries `{kind, institutionId?, credentialId?, queue?, jobId?}`: internal ids
   only, parsed against an allow-list on both ends (UUID fields, queue-name pattern), so a token cannot ride in a field. The
   recipient is not in the job: the worker reads `OPS_ALERT_EMAIL` and mails through its existing SMTP transport.
2. **Triggers.** The API enqueues on VERIFICATION_FAILED (integrity, not a compromised key) and on card integrity failure (both
   the dashboard and the holder card routes). The worker enqueues `JOB_FAILED` when a job fails its last retry
   (account mail, card render, holder delivery, import batch, audit head). Enqueue is fire and forget: it never delays or
   fails a request, and the log line is written first and always.
3. **Unset = log only.** The API wires the queue only when `OPS_ALERT_EMAIL` is set; the worker registers the handler only then.
4. **At most one email per credential per hour.** Key `ops.alert:credential:<id>` (integrity kinds; JOB_FAILED uses `...:<id>:job`; else `ops.alert:queue:<name>`).
   Layer 1: `singletonKey` + `singletonSeconds: 3600` at enqueue (cheap, slot-aligned). Layer 2: the handler skips when a job
   with the same key completed within the last hour (rolling), reading the pg-boss job table; completed `ops.alert` jobs are
   kept 3 h for this. No migration is needed; the queue is created by `setupPgbossSchema` (so `release_steps` provisions it).
5. **Readiness.** `GET /api/v1/ready`: 200 only if `SELECT 1` and a read of the pg-boss queue table (the API's enqueue-only
   login already has SELECT on it) both succeed within 2 s each; else 503. Body is fixed words, no error text. Concurrent
   requests share one probe. `/health` stays liveness.

## Consequences
- Alert mail uses the same SMTP relay as holder mail, so a dead relay cannot alert: monitor `/ready` externally too.
- A burst of different tampered credentials sends one email each (bounded by the number of credentials, per hour).
- The API and the worker must carry the same `OPS_ALERT_EMAIL`; if only the API has it, alerts wait in the queue.
