'use client';

import Link from 'next/link';
import { api } from '@/lib/api';
import { buildQuery, formatDate, STATUSES } from '@/lib/dashboard';
import type { CredentialRow, Stats } from '@/lib/dash-types';
import { Card, EmptyState, Loading, StatusChip, tableCls, tdCls, thCls, useLoad } from '@/components/dash';
import { Icon } from '@/components/icons';
import { RowActions } from '@/components/row-actions';
import { btnBase, btnKind, linkClass } from '@/components/ui';

const RECENT = 8;
const load = () => api.get<Stats>('/dashboard/stats');
const loadRecent = () => api.get<{ items: CredentialRow[] }>(`/credentials${buildQuery({ limit: RECENT })}`);

export function Overview() {
  const { data, error, loading } = useLoad(load);
  const recent = useLoad(loadRecent);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold text-ink">Overview</h1>
        <Link
          href="/dashboard/credentials/new"
          className={`${btnBase} ${btnKind.primary}`}
        >
          Issue a credential
        </Link>
      </div>
      <Loading error={error} loading={loading} />
      {data && (
        <section aria-label={`Credentials: ${data.total} total`} className="mb-6">
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <li className="rounded-lg border border-line bg-panel p-3 shadow-sm">
              <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted">
                <Icon name="credentials" size={14} />
                TOTAL
              </p>
              <p className="mt-1 text-2xl font-bold">
                <Link className={linkClass} href="/dashboard/credentials">
                  {data.total}
                </Link>
              </p>
            </li>
            {STATUSES.filter((s) => s !== 'DRAFT').map((s) => (
              <li key={s} className="rounded-lg border border-line bg-panel p-3 shadow-sm">
                <StatusChip status={s} />
                <p className="mt-1 text-2xl font-bold">
                  <Link className={linkClass} href={`/dashboard/credentials${buildQuery({ status: s })}`}>
                    {data.byStatus[s] ?? 0}
                  </Link>
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Card title="Recent credentials">
        <Loading error={recent.error} loading={recent.loading} />
        {recent.data && recent.data.items.length === 0 && <EmptyState>No credentials yet.</EmptyState>}
        {recent.data && recent.data.items.length > 0 && (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <caption className="sr-only">Recent credentials</caption>
              <thead>
                <tr>
                  <th className={thCls}>Number</th>
                  <th className={thCls}>Holder</th>
                  <th className={thCls}>Type</th>
                  <th className={thCls}>Status</th>
                  <th className={thCls}>Issued</th>
                  <th className={`${thCls} text-right`}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {recent.data.items.map((r) => (
                  <tr key={r.id}>
                    <td className={tdCls}>{r.credentialNumber}</td>
                    <td className={tdCls}>{r.holder.fullName}</td>
                    <td className={tdCls}>{r.type.name}</td>
                    <td className={tdCls}>
                      <StatusChip status={r.status} />
                    </td>
                    <td className={tdCls}>{formatDate(r.issuedAt)}</td>
                    <td className={`${tdCls} text-right`}>
                      <RowActions id={r.id} number={r.credentialNumber} status={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-sm">
          <Link className={linkClass} href="/dashboard/credentials">
            All credentials
          </Link>
        </p>
      </Card>
    </>
  );
}
