// Contracts for card.rerender_scope and card.preview (T-077, ADR 0052 (c)). Shared by the producers (API) and the worker.
// Free of heavy imports on purpose. Jobs carry ids only: no template, no holder data, no token.

export const CARD_RERENDER_QUEUE = 'card.rerender_scope';
export const CARD_PREVIEW_QUEUE = 'card.preview';

export type RerenderKind = 'ID_CARD' | 'CERTIFICATE';

/** `kind: null` = every kind of the institution (a theme change); `credentialTypeId` narrows to one type. */
export interface CardRerenderJob {
  institutionId: string;
  kind: RerenderKind | null;
  credentialTypeId: string | null;
}

export interface CardPreviewJob {
  institutionId: string;
  previewId: string;
}

/** The fan-out only enqueues card.render jobs (singleton per credential), so a retry is harmless. */
export const CARD_RERENDER_QUEUE_OPTIONS = {
  // 'short': at most one QUEUED fan-out per scope; a new publish while one is running queues another.
  policy: 'short',
  retryLimit: 5,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 1800,
  retentionSeconds: 24 * 3600,
  deleteAfterSeconds: 24 * 3600,
} as const;

export const CARD_PREVIEW_QUEUE_OPTIONS = {
  policy: 'short',
  retryLimit: 2,
  retryDelay: 10,
  retryBackoff: true,
  expireInSeconds: 120,
  retentionSeconds: 3600,
  deleteAfterSeconds: 3600,
} as const;

/** One pending fan-out per (institution, kind, type); repeated publishes collapse. */
export const cardRerenderSingletonKey = (j: CardRerenderJob): string =>
  `card.rerender:${j.institutionId}:${j.kind ?? '*'}:${j.credentialTypeId ?? '*'}`;
export const cardPreviewSingletonKey = (previewId: string): string => `card.preview:${previewId}`;

export class InvalidCardRerenderJobError extends Error {
  constructor() {
    super('invalid card rerender job payload');
    this.name = 'InvalidCardRerenderJobError';
  }
}
export class InvalidCardPreviewJobError extends Error {
  constructor() {
    super('invalid card preview job payload');
    this.name = 'InvalidCardPreviewJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCardRerenderJobData(data: unknown): CardRerenderJob {
  if (typeof data !== 'object' || data === null) throw new InvalidCardRerenderJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidCardRerenderJobError();
  const kind = d.kind ?? null;
  if (kind !== null && kind !== 'ID_CARD' && kind !== 'CERTIFICATE') throw new InvalidCardRerenderJobError();
  const typeId = d.credentialTypeId ?? null;
  if (typeId !== null && (typeof typeId !== 'string' || !UUID.test(typeId))) throw new InvalidCardRerenderJobError();
  return { institutionId: d.institutionId.toLowerCase(), kind, credentialTypeId: typeId === null ? null : (typeId as string).toLowerCase() };
}

export function parseCardPreviewJobData(data: unknown): CardPreviewJob {
  if (typeof data !== 'object' || data === null) throw new InvalidCardPreviewJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidCardPreviewJobError();
  if (typeof d.previewId !== 'string' || !UUID.test(d.previewId)) throw new InvalidCardPreviewJobError();
  return { institutionId: d.institutionId.toLowerCase(), previewId: d.previewId.toLowerCase() };
}

/** Output keys of a preview (ADR 0052 (c) "Preview"); the API signs GET URLs for the same keys. */
export function previewStorageKeys(institutionId: string, previewId: string): { front: string; back: string } {
  const base = `institutions/${institutionId}/design-previews/${previewId}`;
  return { front: `${base}.png`, back: `${base}-back.png` };
}

export interface CardDesignSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}

/** Returns false when a fan-out for the same scope is already queued. */
export async function enqueueCardRerender(boss: CardDesignSender, job: CardRerenderJob): Promise<boolean> {
  const clean = parseCardRerenderJobData(job);
  const id = await boss.send(CARD_RERENDER_QUEUE, clean, { singletonKey: cardRerenderSingletonKey(clean) });
  return id !== null;
}

export async function enqueueCardPreview(boss: CardDesignSender, job: CardPreviewJob): Promise<boolean> {
  const clean = parseCardPreviewJobData(job);
  const id = await boss.send(CARD_PREVIEW_QUEUE, clean, { singletonKey: cardPreviewSingletonKey(clean.previewId) });
  return id !== null;
}
