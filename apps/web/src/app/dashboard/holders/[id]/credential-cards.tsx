import Link from 'next/link';
import { formatDate } from '@/lib/dashboard';
import { tapButtonFull } from '@/lib/phone';
import { linkable } from '@/lib/holders';
import { StatusChip } from '@/components/dash';
import { useInstitutionLeft } from '@/components/institution-left';
import { btnBase, btnKind, linkClass } from '@/components/ui';

export interface CredentialRow {
  id: string;
  credentialNumber: string;
  type: { name: string };
  status: string;
  storedStatus: string;
  issuedAt: string | null;
  expiresAt: string | null;
}

/** Below 640 px the holder's credentials are cards, not a table (T-089). The table shows from 640 px up. */
export function CredentialCards(props: {
  credentials: CredentialRow[];
  archived: boolean;
  onSendLink: (c: { id: string; number: string }) => void;
}) {
  const left = useInstitutionLeft();
  return (
    <ul aria-label="Credentials" className="space-y-3 sm:hidden">
      {props.credentials.map((c) => (
        <li key={c.id} className="rounded-lg border border-line bg-panel p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link className={`${linkClass} min-w-0 break-all font-semibold`} href={`/dashboard/credentials/${encodeURIComponent(c.id)}`}>
              {c.credentialNumber}
            </Link>
            <StatusChip status={c.status} />
          </div>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-xs text-muted">Type</dt>
            <dd className="min-w-0 break-words text-ink">{c.type.name}</dd>
            <dt className="text-xs text-muted">Issued</dt>
            <dd className="text-ink">{formatDate(c.issuedAt)}</dd>
            <dt className="text-xs text-muted">Expires</dt>
            <dd className="text-ink">{formatDate(c.expiresAt)}</dd>
          </dl>
          {!left && linkable(c.storedStatus) && !props.archived && (
            <button
              type="button"
              onClick={() => props.onSendLink({ id: c.id, number: c.credentialNumber })}
              className={`${btnBase} ${btnKind.secondary} mt-3 ${tapButtonFull}`}
            >
              Send a new link
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
