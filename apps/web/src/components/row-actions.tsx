import Link from 'next/link';
import { rowActionsFor, type RowAction } from '@/lib/row-actions';
import { Icon } from './icons';

/**
 * Icon actions for one credential row. Each has an aria-label (credential-specific), a native tooltip (title)
 * and a CSS tooltip for keyboard focus. Suspend, reinstate, reissue and revoke open the detail page, where the
 * required reason (and the "this is final" confirmation for revoke) is collected; nothing changes from a row click.
 */
export function RowActions({ id, number, status, erased = false }: { id: string; number: string; status: string; erased?: boolean }) {
  const detail = `/dashboard/credentials/${encodeURIComponent(id)}`;
  const hrefFor = (a: RowAction): string => (a.id === 'download' ? `/api/v1/credentials/${encodeURIComponent(id)}/card.png` : detail);
  return (
    <div className="inline-flex items-center justify-end gap-0.5">
      {rowActionsFor(status, erased).map((a) => {
        const text = `${a.label}: credential ${number}`;
        const cls = `group relative inline-flex rounded-md p-1.5 hover:bg-subtle ${a.danger ? 'text-bad' : 'text-ink'}`;
        const tip = (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-7 right-0 z-10 hidden whitespace-nowrap rounded bg-igaro-ink px-2 py-0.5 text-xs text-igaro-paper group-hover:block group-focus-visible:block"
          >
            {a.label}
          </span>
        );
        return a.id === 'download' ? (
          <a key={a.id} href={hrefFor(a)} aria-label={text} title={a.label} className={cls}>
            <Icon name="download" />
            {tip}
          </a>
        ) : (
          <Link key={a.id} href={hrefFor(a)} aria-label={text} title={a.label} className={cls}>
            <Icon name={a.id} />
            {tip}
          </Link>
        );
      })}
    </div>
  );
}
