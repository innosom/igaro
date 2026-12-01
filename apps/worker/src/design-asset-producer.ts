// Producer side of design.asset.process (T-076, ADR 0052). Used by the API (implements its DesignAssetQueue).
// Ids only; a queued duplicate is a no-op, not an error.
import { enqueueDesignAsset, type DesignAssetJob, type DesignAssetSender } from './design-asset-job.js';

export interface DesignAssetQueue {
  enqueue(job: DesignAssetJob): Promise<void>;
}

export class PgBossDesignAssetQueue implements DesignAssetQueue {
  constructor(private readonly boss: DesignAssetSender) {}

  async enqueue(job: DesignAssetJob): Promise<void> {
    await enqueueDesignAsset(this.boss, job);
  }
}
