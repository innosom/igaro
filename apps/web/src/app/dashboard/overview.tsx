'use client';

import { useCallback, useState } from 'react';
import { api, describeError } from '@/lib/api';
import { showGettingStarted, type OverviewData } from '@/lib/overview';
import { Loading, useLoad } from '@/components/dash';
import { useInstitutionLeft } from '@/components/institution-left';
import { Alert } from '@/components/ui';
import {
  AttentionCard,
  GettingStartedCard,
  QuickActions,
  RecentCard,
  ScanCard,
  StatusTiles,
} from './overview-cards';

const load = () => api.get<OverviewData>('/overview');

export function Overview() {
  const { data, error, loading, reload } = useLoad(load);
  const left = useInstitutionLeft();
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hideError, setHideError] = useState<string | null>(null);

  const hide = useCallback(async () => {
    setBusy(true);
    setHideError(null);
    try {
      await api.post('/overview/getting-started/dismiss', {});
      setHidden(true);
      reload();
    } catch (e) {
      setHideError(describeError(e));
    } finally {
      setBusy(false);
    }
  }, [reload]);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink">Overview</h1>
        <QuickActions />
      </div>
      <Loading error={error} loading={loading} />
      {data && (
        <>
          <StatusTiles counts={data.counts} />
          <div className="grid grid-cols-1 gap-x-6 lg:grid-cols-2">
            <div className="min-w-0">
              <AttentionCard attention={data.attention} />
              <RecentCard recent={data.recent} />
            </div>
            <div className="min-w-0">
              {!left && !hidden && showGettingStarted(data.gettingStarted) && (
                <>
                  {hideError && <Alert kind="error">{hideError}</Alert>}
                  <GettingStartedCard flags={data.gettingStarted} onHide={hide} busy={busy} />
                </>
              )}
              <ScanCard scans={data.scans} />
            </div>
          </div>
        </>
      )}
    </>
  );
}
