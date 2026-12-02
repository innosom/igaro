// Producer side of card.rerender_scope and card.preview (T-077, ADR 0052). Used by the API (implements its
// CardRerenderQueue and CardPreviewQueue). Ids only; a queued duplicate is a no-op, not an error.
import {
  enqueueCardPreview,
  enqueueCardRerender,
  type CardDesignSender,
  type CardPreviewJob,
  type CardRerenderJob,
} from './card-design-job.js';

export interface CardRerenderQueue {
  enqueue(job: CardRerenderJob): Promise<void>;
}
export interface CardPreviewQueue {
  enqueue(job: CardPreviewJob): Promise<void>;
}

export class PgBossCardRerenderQueue implements CardRerenderQueue {
  constructor(private readonly boss: CardDesignSender) {}
  async enqueue(job: CardRerenderJob): Promise<void> {
    await enqueueCardRerender(this.boss, job);
  }
}

export class PgBossCardPreviewQueue implements CardPreviewQueue {
  constructor(private readonly boss: CardDesignSender) {}
  async enqueue(job: CardPreviewJob): Promise<void> {
    await enqueueCardPreview(this.boss, job);
  }
}
