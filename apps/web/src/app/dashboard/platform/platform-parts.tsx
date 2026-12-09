import { alertResultLabel, statTiles, type PlatformAlert, type PlatformStats } from '@/lib/platform';
import { RelativeTime } from '@/components/relative-time';
import { Card } from '@/components/dash';
import { Icon } from '@/components/icons';
import { btnBase, btnKind } from '@/components/ui';

/** Four stat tiles in the Overview tile style: 2x2 on phones, one row from 1024 px. */
export function PlatformStatTiles({ stats }: { stats: PlatformStats }) {
  return (
    <section aria-label="Platform figures" className="mb-6">
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {statTiles(stats).map((t) => (
          <li
            key={t.key}
            data-tile={t.key}
            data-alert={t.alert ? 'true' : undefined}
            className={`rounded-lg border bg-panel p-3 shadow-sm ${t.alert ? 'border-2 border-bad-line' : 'border-line'}`}
          >
            <p className="text-sm font-semibold text-ink">{t.label}</p>
            <p className="mt-1 text-2xl font-bold text-ink">{t.value}</p>
            <p className={`text-xs ${t.alert ? 'font-medium text-bad' : 'text-muted'}`}>{t.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The newest failed verification, with a button that opens the full list. */
export function AlertsStrip({ alerts, open, onToggle }: { alerts: PlatformAlert[]; open: boolean; onToggle: () => void }) {
  const newest = alerts[0];
  return (
    <section aria-label="Forgery alerts" className="mb-6 rounded-lg border border-line bg-panel p-3 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        {newest ? (
          <p className="min-w-0 text-sm text-ink">
            <Icon name="revoked" size={16} className="mr-1.5 inline align-text-bottom text-bad" />
            <strong>{alertResultLabel(newest.result)}</strong> at {newest.institutionName}
            {newest.credentialNumber ? ` (${newest.credentialNumber})` : ''},{' '}
            <RelativeTime iso={newest.time} />
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-ink">
            <Icon name="verified" size={16} />
            No failed verifications. All good.
          </p>
        )}
        {newest && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls="platform-alerts-list"
            onClick={onToggle}
            className={`${btnBase} ${btnKind.secondary} max-sm:min-h-11 max-sm:w-full`}
          >
            {open ? 'Hide alerts' : 'View all'}
          </button>
        )}
      </div>
    </section>
  );
}

/** All recent failed verifications: cards on phones, a table from 640 px. No IP, agent or token is ever shown. */
export function AlertsList({ alerts }: { alerts: PlatformAlert[] }) {
  return (
    <div id="platform-alerts-list">
      <Card title="Forgery alerts">
        <ul aria-label="Alerts" className="divide-y divide-line">
          {alerts.map((a, i) => (
            <li key={`${a.time}-${i}`} className="py-2 text-sm first:pt-0 last:pb-0">
              <p className="flex flex-wrap items-center justify-between gap-x-3">
                <strong className="text-ink">{alertResultLabel(a.result)}</strong>
                <RelativeTime iso={a.time} className="text-xs text-muted" />
              </p>
              <p className="break-words">
                {a.institutionName} <span className="text-muted">({a.institutionSlug})</span>
              </p>
              <p className="break-all text-xs text-muted">Credential {a.credentialNumber ?? 'unknown'}</p>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
