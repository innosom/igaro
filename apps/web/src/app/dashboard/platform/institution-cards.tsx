import Link from 'next/link';
import type { PlatformInstitution } from '@/lib/platform';
import { inviteLabel } from '@/lib/platform';
import { StatusChip, tableCls, tdCls, thCls } from '@/components/dash';
import { Icon } from '@/components/icons';
import { linkClass } from '@/components/ui';

/** Key ids are long: show the start and end. */
export function truncateKid(kid: string, keep = 8): string {
  return kid.length <= keep * 2 + 1 ? kid : `${kid.slice(0, keep)}…${kid.slice(-keep)}`;
}

export const institutionHref = (id: string): string => `/dashboard/platform/institutions/${encodeURIComponent(id)}`;

/**
 * Admin invite text. No status colours (they are for credential status only): Accepted is normal text (Ink, Paper in dark),
 * Pending is muted Stone, Invite expired is plain Ink text with a small kit icon (not a pill). All use theme tokens, so they
 * stay readable in light, dark and system themes.
 */
export function InviteText({ state }: { state: PlatformInstitution['firstAdminInvite'] }) {
  const l = inviteLabel(state);
  if (l.tone === 'expired') {
    return (
      <span data-invite="expired" className="inline-flex items-center gap-1 font-medium text-ink">
        <Icon name="expired" size={14} />
        {l.text}
      </span>
    );
  }
  return (
    <span data-invite={l.tone} className={l.tone === 'muted' ? 'font-medium text-muted' : 'font-medium text-ink'}>
      {l.text}
    </span>
  );
}

/** Below 640 px institutions are tappable cards (44 px minimum), not a table. The table shows from 640 px up. */
export function InstitutionCards({ items }: { items: PlatformInstitution[] }) {
  return (
    <ul aria-label="Institutions" className="space-y-3 sm:hidden">
      {items.map((i) => (
        <li key={i.id}>
          <Link
            href={institutionHref(i.id)}
            aria-label={`Open ${i.name}`}
            className="block min-h-11 rounded-lg border border-line bg-panel p-3 hover:bg-subtle"
          >
            <span className="flex flex-wrap items-start justify-between gap-2">
              <span className="min-w-0 break-words font-semibold text-ink">{i.name}</span>
              <StatusChip status={i.status} />
            </span>
            <span className="block break-all text-sm text-muted">{i.slug}</span>
            <span className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
              <span>
                <span className="text-xs text-muted">Admin invite </span>
                <InviteText state={i.firstAdminInvite} />
              </span>
              <span>
                <span className="text-xs text-muted">Credentials </span>
                <span className="font-semibold text-ink">{i.credentialCount ?? 0}</span>
              </span>
            </span>
            <span className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-ink underline underline-offset-2">
              Open
              <span aria-hidden="true">›</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function InstitutionTable({ items }: { items: PlatformInstitution[] }) {
  return (
    <div className="overflow-x-auto max-sm:hidden">
      <table className={tableCls}>
        <caption className="sr-only">Institutions</caption>
        <thead>
          <tr>
            <th className={thCls}>Name</th>
            <th className={thCls}>Status</th>
            <th className={thCls}>Admin invite</th>
            <th className={thCls}>Credentials</th>
            <th className={thCls}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id}>
              <td className={tdCls}>
                <span className="block font-semibold text-ink">{i.name}</span>
                <span className="block break-all text-xs text-muted">{i.slug}</span>
              </td>
              <td className={tdCls}>
                <StatusChip status={i.status} />
              </td>
              <td className={tdCls}>
                <InviteText state={i.firstAdminInvite} />
              </td>
              <td className={tdCls}>{i.credentialCount ?? 0}</td>
              <td className={tdCls}>
                <Link href={institutionHref(i.id)} aria-label={`Open ${i.name}`} className={`${linkClass} inline-flex min-h-11 items-center`}>
                  Open
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
