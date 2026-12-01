// Contract for design.asset.process (T-076, ADR 0052 (d)). Shared by the producer (API) and the worker.
// Free of heavy imports on purpose. The job carries ids only: no file name, no bytes, no storage key.

export const DESIGN_ASSET_QUEUE = 'design.asset.process';

export interface DesignAssetJob {
  institutionId: string;
  assetId: string;
}

/**
 * Retry with backoff. Processing is idempotent: the output key is derived from the asset id and the row only moves out of
 * PROCESSING once. The job limit of 30 s (PDF_TOO_COMPLEX) is enforced inside the job; pg-boss expiry is a backstop.
 */
export const DESIGN_ASSET_QUEUE_OPTIONS = {
  // 'short': at most one QUEUED job per singletonKey (one per asset), unlimited active.
  policy: 'short',
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 180,
  retentionSeconds: 24 * 3600,
  deleteAfterSeconds: 24 * 3600,
} as const;

/** One pending processing job per asset; a second enqueue while one is queued is a no-op. */
export const designAssetSingletonKey = (assetId: string): string => `design.asset:${assetId}`;

export class InvalidDesignAssetJobError extends Error {
  constructor() {
    super('invalid design asset job payload');
    this.name = 'InvalidDesignAssetJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDesignAssetJobData(data: unknown): DesignAssetJob {
  if (typeof data !== 'object' || data === null) throw new InvalidDesignAssetJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidDesignAssetJobError();
  if (typeof d.assetId !== 'string' || !UUID.test(d.assetId)) throw new InvalidDesignAssetJobError();
  return { institutionId: d.institutionId.toLowerCase(), assetId: d.assetId.toLowerCase() };
}

/** Quarantine key the API writes the upload to (apps/api/src/design-assets.ts `sourceKey`). */
export const designAssetSourceKey = (institutionId: string, assetId: string): string =>
  `institutions/${institutionId}/design-assets/${assetId}/source`;

/** Output keys by purpose (ADR 0052 (d) "Keys"). The ADR 0028 logo prefix check and the mail logo rule keep working. */
export function designAssetOutputKey(institutionId: string, assetId: string, purpose: 'LOGO' | 'LOGO_DARK' | 'BACKGROUND'): string {
  const base = `institutions/${institutionId}`;
  if (purpose === 'LOGO') return `${base}/logo/${assetId}.png`;
  if (purpose === 'LOGO_DARK') return `${base}/logo-dark/${assetId}.png`;
  return `${base}/design-assets/${assetId}.png`;
}

export interface DesignAssetSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}
/** Enqueue helper for a pg-boss-like sender (API side). Returns false when a job is already queued. */
export async function enqueueDesignAsset(boss: DesignAssetSender, job: DesignAssetJob): Promise<boolean> {
  const clean = parseDesignAssetJobData(job);
  const id = await boss.send(DESIGN_ASSET_QUEUE, clean, { singletonKey: designAssetSingletonKey(clean.assetId) });
  return id !== null;
}
