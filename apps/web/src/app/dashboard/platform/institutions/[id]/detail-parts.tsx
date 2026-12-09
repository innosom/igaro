import { canResend, historyEvents, type InstitutionDetail } from '@/lib/platform';
import { RelativeTime } from '@/components/relative-time';
import { Card, StatusChip } from '@/components/dash';
import { btnBase, btnKind } from '@/components/ui';
import { InviteText, truncateKid } from '../../institution-cards';

export function AdminsCard({ admins, busyId, onResend }: { admins: InstitutionDetail['admins']; busyId: string | null; onResend: (id: string) => void }) {
  return (
    <Card title="Admins">
      {admins.length === 0 ? (
        <p className="text-sm">This institution has no admin.</p>
      ) : (
        <ul className="divide-y divide-line">
          {admins.map((a) => {
            return (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p className="break-all font-medium text-ink">{a.email}</p>
                  <p className="text-sm">
                    <InviteText state={a.inviteState} />
                    {a.invitedAt && (
                      <span className="text-muted">
                        {' '}
                        · invited <RelativeTime iso={a.invitedAt} />
                      </span>
                    )}
                    {a.acceptedAt && (
                      <span className="text-muted">
                        {' '}
                        · accepted <RelativeTime iso={a.acceptedAt} />
                      </span>
                    )}
                  </p>
                </div>
                {canResend(a.inviteState) && (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => onResend(a.id)}
                    aria-label={`Resend invite to ${a.email}`}
                    className={`${btnBase} ${btnKind.primary} max-sm:min-h-11 max-sm:w-full`}
                  >
                    {busyId === a.id ? 'Sending...' : 'Resend invite'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** View only: the key id and its state. Rotation belongs to the institution itself. */
export function KeyCard({ keys, activeKid }: { keys: InstitutionDetail['keys']; activeKid: string | null }) {
  return (
    <Card title="Signing key">
      {keys.length === 0 ? (
        <p className="text-sm">No signing key.</p>
      ) : (
        <ul className="divide-y divide-line text-sm">
          {keys.map((k) => (
            <li key={k.kid} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0">
              <code className="min-w-0 break-all text-ink" title={k.kid}>
                {truncateKid(k.kid)}
              </code>
              <span>
                <span className="font-medium text-ink">{k.kid === activeKid ? 'Active' : k.status.charAt(0) + k.status.slice(1).toLowerCase()}</span>
                <span className="text-muted"> · created <RelativeTime iso={k.createdAt} /></span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function HistoryCard({ detail }: { detail: InstitutionDetail }) {
  return (
    <Card title="History">
      <ol className="space-y-3 text-sm">
        {historyEvents(detail).map((e) => (
          <li key={e.key} data-event={e.key}>
            <p>
              <strong className="text-ink">{e.label}</strong> <span className="text-muted"><RelativeTime iso={e.at} /></span>
            </p>
            {e.note && <p className="break-words">Reason: {e.note}</p>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** Confirmation toast: a polite live region fixed to the bottom, inside the screen width on a phone. The caller clears it after a few seconds. */
export function Toast({ message, kind = 'success', onClose }: { message: string; kind?: 'success' | 'warn'; onClose: () => void }) {
  return (
    <div
      role="status"
      data-testid="toast"
      className={`fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-md items-start justify-between gap-3 rounded-md border-l-4 p-3 text-sm shadow-lg ${
        kind === 'success' ? 'border-ok-line bg-ok-soft text-ok' : 'border-warn-line bg-warn-soft text-warn'
      }`}
    >
      <span className="min-w-0 break-words">
        <strong>{kind === 'success' ? 'Done: ' : 'Note: '}</strong>
        {message}
      </span>
      <button type="button" onClick={onClose} className="inline-flex min-h-11 shrink-0 items-center px-2 font-semibold underline">
        Dismiss
      </button>
    </div>
  );
}

export function TitleRow({ name, status, slug }: { name: string; status: string; slug: string }) {
  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="min-w-0 break-words text-ink">{name}</h1>
        <StatusChip status={status} />
      </div>
      <p className="break-all text-sm text-muted">{slug}</p>
    </div>
  );
}
