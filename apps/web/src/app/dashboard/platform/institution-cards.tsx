'use client';

import { useState } from 'react';
import { formatDate } from '@/lib/dashboard';
import { tapButtonFull } from '@/lib/phone';
import type { PlatformInstitution } from '@/lib/platform';
import { StatusChip } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Field, btnBase, btnKind } from '@/components/ui';

/** Key ids are long: show the start and end, the copy button gives the whole id. */
export function truncateKid(kid: string, keep = 8): string {
  return kid.length <= keep * 2 + 1 ? kid : `${kid.slice(0, keep)}…${kid.slice(-keep)}`;
}

function CopyKid({ kid }: { kid: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={done ? 'Key id copied' : `Copy key id ${kid}`}
      onClick={() => {
        void navigator.clipboard?.writeText(kid).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 2000);
        }, () => undefined);
      }}
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-line-strong bg-panel text-ink hover:bg-subtle"
    >
      <Icon name="copy" size={18} />
    </button>
  );
}

/** Below 640 px institutions are cards, not a table (T-089). The table shows from 640 px up. */
export function InstitutionCards(props: {
  items: PlatformInstitution[];
  busy: boolean;
  suspending: string | null;
  reason: string;
  reasonError?: string;
  onReason: (v: string) => void;
  onStartSuspend: (id: string) => void;
  onCancelSuspend: () => void;
  onSetStatus: (i: PlatformInstitution, status: 'ACTIVE' | 'SUSPENDED') => void;
}) {
  const full = `${btnBase} ${tapButtonFull}`;
  return (
    <ul aria-label="Institutions" className="space-y-3 sm:hidden">
      {props.items.map((i) => (
        <li key={i.id} className="rounded-lg border border-line bg-panel p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 break-words font-semibold text-ink">{i.name}</p>
            <StatusChip status={i.status} />
          </div>
          <p className="break-all text-sm text-muted">{i.slug}</p>
          <div className="mt-2 flex items-center gap-2 text-sm">
            <span className="text-xs text-muted">Key</span>
            {i.activeKid ? (
              <>
                <code className="min-w-0 flex-1 truncate text-ink" title={i.activeKid}>
                  {truncateKid(i.activeKid)}
                </code>
                <CopyKid kid={i.activeKid} />
              </>
            ) : (
              <span className="text-ink">None</span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted">Created {formatDate(i.createdAt)}</p>
          <div className="mt-3">
            {i.status === 'SUSPENDED' ? (
              <button type="button" disabled={props.busy} onClick={() => props.onSetStatus(i, 'ACTIVE')} className={`${full} ${btnKind.secondary}`}>
                Reactivate
              </button>
            ) : props.suspending === i.id ? (
              <div>
                <Field
                  id={`creason-${i.id}`}
                  label={`Reason for suspending ${i.name}`}
                  value={props.reason}
                  onChange={props.onReason}
                  error={props.reasonError}
                />
                <button type="button" disabled={props.busy} onClick={() => props.onSetStatus(i, 'SUSPENDED')} className={`${full} ${btnKind.danger}`}>
                  Confirm suspend
                </button>
                <button type="button" onClick={props.onCancelSuspend} className={`${full} ${btnKind.secondary} mt-2`}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => props.onStartSuspend(i.id)} className={`${full} ${btnKind.secondary}`}>
                Suspend
              </button>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
