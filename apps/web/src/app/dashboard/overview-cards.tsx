import Link from 'next/link';
import { ShieldAlert } from 'lucide-react';
import { buildQuery, STATUSES } from '@/lib/dashboard';
import { RelativeTime } from '@/components/relative-time';
import { groupedText, groupRecent } from '@/lib/relative-time';
import {
  attentionLines,
  barHeights,
  checklist,
  dayLabel,
  type GettingStartedFlags,
  type OverviewData,
} from '@/lib/overview';
import { STATUS_MARKS } from '@/lib/status-marks';
import { Card, EmptyState, StatusChip, TotalChip } from '@/components/dash';
import { Icon } from '@/components/icons';
import { WriteOnly, useInstitutionLeft } from '@/components/institution-left';
import { isChangePage } from '@/lib/left';
import { StatusBadge } from '@/components/status-mark';
import { btnBase, btnKind, linkClass } from '@/components/ui';

const secondary = `${btnBase} ${btnKind.secondary}`;

export function QuickActions() {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Quick actions">
      <WriteOnly>
        <Link href="/dashboard/credentials/new" className={`${btnBase} ${btnKind.primary} gap-1.5`}>
          <Icon name="issue" size={16} />
          Issue
        </Link>
        <Link href="/dashboard/import" className={`${secondary} gap-1.5`}>
          <Icon name="import" size={16} />
          Import
        </Link>
        <Link href="/dashboard/holders" className={`${secondary} gap-1.5`}>
          <Icon name="holders" size={16} />
          Add holder
        </Link>
        <Link href="/dashboard/branding" className={`${secondary} gap-1.5`}>
          <Icon name="branding" size={16} />
          Branding
        </Link>
      </WriteOnly>
    </div>
  );
}

export function StatusTiles({ counts }: { counts: OverviewData['counts'] }) {
  return (
    <section aria-label={`Credentials: ${counts.total} total`} className="mb-6">
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <li className="rounded-lg border border-line bg-panel p-3 shadow-sm">
          <TotalChip />
          <p className="mt-1 text-2xl font-bold">
            <Link className={linkClass} href="/dashboard/credentials">
              {counts.total}
            </Link>
          </p>
        </li>
        {STATUSES.filter((s) => s !== 'DRAFT').map((s) => (
          <li key={s} className="rounded-lg border border-line bg-panel p-3 shadow-sm">
            <StatusChip status={s} />
            <p className="mt-1 text-2xl font-bold">
              <Link className={linkClass} href={`/dashboard/credentials${buildQuery({ status: s })}`}>
                {counts.byStatus[s] ?? 0}
              </Link>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function AttentionCard({ attention }: { attention: OverviewData['attention'] }) {
  const lines = attentionLines(attention);
  const left = useInstitutionLeft();
  return (
    <Card title="Needs your attention">
      {lines.length === 0 ? (
        <p className="flex items-center gap-2 text-sm">
          <Icon name="verified" size={18} />
          All good. Nothing needs your attention.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {lines.map((l) => (
            <li key={l.key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm first:pt-0 last:pb-0">
              <span>{l.text}</span>
              {!(left && isChangePage(l.href.split('?')[0])) && (
                <Link className={linkClass} href={l.href}>
                  {l.linkLabel}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function ScanBars({ daily }: { daily: OverviewData['scans']['daily'] }) {
  const heights = barHeights(daily);
  return (
    <>
      {/* The bars are decoration; the list below carries the same numbers for screen readers. */}
      <div aria-hidden="true" data-testid="scan-bars" className="mt-3 flex h-20 items-end gap-0.5 border-b border-line">
        {daily.map((d, i) => (
          <div key={d.day} className="flex h-full flex-1 items-end">
            <div
              data-bar={d.day}
              className="w-full rounded-t-sm bg-igaro-amber"
              style={{ height: `${heights[i]}%`, minHeight: d.count > 0 ? 2 : 0 }}
            />
          </div>
        ))}
      </div>
      <p aria-hidden="true" className="mt-1 flex justify-between text-xs text-muted">
        <span>{daily[0] ? dayLabel(daily[0].day) : ''}</span>
        <span>{daily.length > 0 ? 'Today' : ''}</span>
      </p>
      <table className="sr-only" data-testid="scan-table">
        <caption>Scans per day, last 30 days</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Scans</th>
          </tr>
        </thead>
        <tbody>
          {daily.map((d) => (
            <tr key={d.day}>
              <th scope="row">{d.day}</th>
              <td>{d.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function ScanCard({ scans }: { scans: OverviewData['scans'] }) {
  const none = scans.last30Days === 0;
  return (
    <Card title="Scan activity">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-4xl font-bold text-ink">{scans.last7Days}</span>
        <span className="text-sm text-muted">scans in the last 7 days</span>
      </p>
      <p className="text-sm text-muted">{scans.last30Days} in the last 30 days</p>
      {none ? (
        <EmptyState>No scans yet. They appear here when someone checks a credential.</EmptyState>
      ) : (
        <ScanBars daily={scans.daily} />
      )}
      <dl className="mt-4 space-y-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <dt className="flex flex-wrap items-center gap-2">
            <span>Revoked, suspended or expired cards scanned</span>
            <span className="inline-flex items-center gap-1">
              <StatusBadge mark={STATUS_MARKS.revoked} className="h-5 w-auto" />
              <StatusBadge mark={STATUS_MARKS.suspended} className="h-5 w-auto" />
              <StatusBadge mark={STATUS_MARKS.expired} className="h-5 w-auto" />
            </span>
          </dt>
          <dd className="font-bold">{scans.revokedSuspendedOrExpired}</dd>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <dt className="flex items-center gap-2">
            <ShieldAlert size={18} aria-hidden="true" focusable="false" className="text-bad" data-icon="shield-alert" />
            <span>Altered or forged credentials detected</span>
          </dt>
          <dd className="font-bold">{scans.verificationFailed}</dd>
        </div>
      </dl>
      <p className="mt-3 text-xs text-muted">Counts only. iGARO never records who scanned.</p>
    </Card>
  );
}

export function RecentCard({ recent }: { recent: OverviewData['recent'] }) {
  return (
    <Card title="Recent activity">
      {recent.length === 0 ? (
        <EmptyState>No activity yet. Actions in your account are listed here.</EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {groupRecent(recent).map((g, i) => (
            <li key={`${g.entry.at}-${i}`} className="py-2 text-sm first:pt-0 last:pb-0">
              <p className="break-words">{groupedText(g)}</p>
              <p className="text-xs text-muted">
                <RelativeTime iso={g.entry.at} />
              </p>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-sm">
        <Link className={linkClass} href="/dashboard/audit">
          See all
        </Link>
      </p>
    </Card>
  );
}

export function GettingStartedCard({ flags, onHide, busy }: { flags: GettingStartedFlags; onHide: () => void; busy?: boolean }) {
  const c = checklist(flags);
  return (
    <Card title="Getting started">
      <p className="text-sm text-muted" id="gs-progress-label">
        {c.done} of {c.total} done
      </p>
      <div
        role="progressbar"
        aria-labelledby="gs-progress-label"
        aria-valuemin={0}
        aria-valuemax={c.total}
        aria-valuenow={c.done}
        className="mt-1 h-2 w-full overflow-hidden rounded-full bg-line"
      >
        <div className="h-full bg-igaro-amber" style={{ width: `${c.percent}%` }} />
      </div>
      <ul className="mt-3 space-y-2 text-sm">
        {c.items.map((i) => (
          <li key={i.key} className="flex items-center gap-2">
            {i.done ? (
              <>
                <Icon name="verified" size={16} />
                <span className="text-muted line-through">{i.label}</span>
                <span className="sr-only">(done)</span>
              </>
            ) : (
              <>
                <span aria-hidden="true" className="inline-block h-4 w-4 rounded-full border border-line-strong" />
                <Link className={linkClass} href={i.href}>
                  {i.label}
                </Link>
              </>
            )}
          </li>
        ))}
      </ul>
      <button type="button" onClick={onHide} disabled={busy} className={`${btnBase} ${btnKind.secondary} mt-4`}>
        Hide this
      </button>
    </Card>
  );
}
