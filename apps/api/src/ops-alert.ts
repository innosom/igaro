// Ops alert emails (T-065, ADR 0047). The structured error log line stays the primary record (ADR 0022); this adds an
// email through the worker when OPS_ALERT_EMAIL is set. Fire and forget: an alert must never slow or fail a request
// (verify has a p95 target) and a queue failure must never suppress the log line.
import type { FastifyBaseLogger } from 'fastify';
import type { OpsAlertJob, OpsAlertQueue } from './notifications.js';

export function raiseOpsAlert(queue: OpsAlertQueue | undefined, log: FastifyBaseLogger | undefined, job: OpsAlertJob): void {
  if (!queue) return;
  // Only ids are handed over, whatever the caller passed.
  const clean: OpsAlertJob = { kind: job.kind, institutionId: job.institutionId, credentialId: job.credentialId };
  const failed = () => log?.error({ event: 'ops_alert.enqueue_failed', kind: job.kind }, 'could not queue ops alert email');
  try {
    void queue.enqueue(clean).catch(failed);
  } catch {
    failed();
  }
}
