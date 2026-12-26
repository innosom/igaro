'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/dashboard';
import { RelativeTime } from '@/components/relative-time';
import { WriteOnly, useInstitutionLeft } from '@/components/institution-left';
import type { HolderProfile } from '@/lib/dash-types';
import {
  ARCHIVED_ISSUE_REASON,
  NEW_LINK_WARNING,
  canIssueTo,
  historyLabel,
  historyReason,
  holderErrorText,
  issueHref,
  linkable,
} from '@/lib/holders';
import { Btn, Card, Loading, PageTitle, StatusChip, tableCls, tdCls, thCls, useLoad } from '@/components/dash';
import { Alert, btnBase, btnKind, linkClass } from '@/components/ui';
import { CredentialCards } from './credential-cards';
import { GroupTag } from '@/components/holders/group-tag';
import { HolderForm } from '@/components/holders/holder-form';
import { useGroups } from '@/components/holders/use-groups';
import { ConfirmDialog } from '@/components/studio/modal';
import { Icon } from '@/components/icons';
import { EraseDangerZone, EraseHolderDialog, ErasedNotice } from '@/components/holders/erase-dialog';
import { eraseDoneText, holderLabel } from '@/lib/erasure';

export function HolderProfileView() {
  const left = useInstitutionLeft();
  const { id } = useParams<{ id: string }>();
  const load = useCallback(() => api.get<HolderProfile>(`/holders/${encodeURIComponent(id)}`), [id]);
  const { data: h, error, loading, reload } = useLoad(load);
  const groups = useGroups();
  const [editing, setEditing] = useState(false);
  const [linkFor, setLinkFor] = useState<{ id: string; number: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [erasing, setErasing] = useState(false);
  const erased = Boolean(h?.erasedAt);

  async function setArchived(archive: boolean) {
    if (!h) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/holders/${encodeURIComponent(h.id)}/${archive ? 'archive' : 'unarchive'}`, {});
      setNotice(archive ? 'The holder is archived. Their existing credentials keep verifying.' : 'The holder is active again.');
      reload();
    } catch (e) {
      setActionError(holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function sendLink() {
    if (!linkFor) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/credentials/${encodeURIComponent(linkFor.id)}/holder-link`);
      setNotice(`A new link for credential ${linkFor.number} was queued for email. The old link no longer works.`);
    } catch (e) {
      setActionError(holderErrorText(e));
    } finally {
      setBusy(false);
      setLinkFor(null);
    }
  }

  return (
    <>
      <p className="mb-2 text-sm">
        <Link className={linkClass} href="/dashboard/holders">
          Back to holders
        </Link>
      </p>
      <Loading error={error} loading={loading} />
      {h && (
        <>
          <PageTitle>{holderLabel(h)}</PageTitle>
          {notice && <Alert kind="success">{notice}</Alert>}
          {actionError && <Alert kind="error">{actionError}</Alert>}
          {erased && <ErasedNotice erasedAt={h.erasedAt} />}
          {!erased && h.archivedAt && <Alert kind="info">This holder is archived. They cannot receive new credentials or links, and their existing credentials still verify.</Alert>}

          {!erased && (
          <Card>
            <div className="flex flex-wrap gap-4">
              {h.hasPhoto ? (
                <img
                  src={`/dashboard/holders/${encodeURIComponent(h.id)}/photo?v=${encodeURIComponent(h.updatedAt)}`}
                  alt={`Photo of ${holderLabel(h)}`}
                  width={96}
                  height={120}
                  className="h-[120px] w-24 rounded-md border border-line object-cover"
                />
              ) : (
                <div className="flex h-[120px] w-24 items-center justify-center rounded-md border border-dashed border-line-strong p-1 text-center text-xs text-muted">
                  No photo yet
                </div>
              )}
              <dl className="min-w-0 flex-1 text-sm">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <dt className="sr-only">Group</dt>
                  <dd>
                    <GroupTag group={h.group} />
                  </dd>
                  {h.archivedAt && (
                    <dd className="rounded border border-line-strong bg-subtle px-1.5 py-0.5 text-xs font-bold text-ink">Archived</dd>
                  )}
                </div>
                <dt className="mt-2 text-xs text-muted">External ID</dt>
                <dd className="break-all text-ink">{h.externalId ?? 'None'}</dd>
                <dt className="mt-2 text-xs text-muted">Email</dt>
                <dd className="break-all text-ink">{h.email ?? 'None'}</dd>
              </dl>
            </div>
            <WriteOnly>
            <div className="mt-4 flex flex-wrap gap-2">
              <Btn onClick={() => setEditing(true)}>Edit</Btn>
              {h.archivedAt ? (
                <Btn disabled={busy} onClick={() => void setArchived(false)}>
                  Unarchive
                </Btn>
              ) : (
                <Btn disabled={busy} onClick={() => void setArchived(true)}>
                  Archive
                </Btn>
              )}
              {canIssueTo(h) ? (
                <Link href={issueHref(h.id)} className={`${btnBase} ${btnKind.primary}`}>
                  <Icon name="issue" size={16} className="mr-1.5" />
                  Issue a credential
                </Link>
              ) : (
                <span className="inline-flex flex-col">
                  <button type="button" disabled aria-describedby="issue-why" className={`${btnBase} ${btnKind.primary}`}>
                    <Icon name="issue" size={16} className="mr-1.5" />
                    Issue a credential
                  </button>
                  <span id="issue-why" className="mt-1 text-xs text-muted">
                    {ARCHIVED_ISSUE_REASON}
                  </span>
                </span>
              )}
            </div>
            </WriteOnly>
          </Card>
          )}

          {!erased && editing && (
            <HolderForm
              holder={h}
              groups={groups.groups}
              onGroupsChanged={groups.reload}
              onCancel={() => setEditing(false)}
              onSaved={(m) => {
                setNotice(m);
                setEditing(false);
                reload();
                groups.reload();
              }}
            />
          )}

          <Card title="Credentials">
            {h.credentials.length === 0 ? (
              <p className="text-sm">No credentials yet.</p>
            ) : (
              <>
              <CredentialCards credentials={h.credentials} archived={!!h.archivedAt || erased} onSendLink={setLinkFor} />
              <div className="hidden overflow-x-auto sm:block">
                <table className={tableCls}>
                  <caption className="sr-only">Credentials of {holderLabel(h)}</caption>
                  <thead>
                    <tr>
                      <th className={thCls}>Number</th>
                      <th className={thCls}>Type</th>
                      <th className={thCls}>Status</th>
                      <th className={thCls}>Issued</th>
                      <th className={thCls}>Expires</th>
                      <th className={thCls}>
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {h.credentials.map((c) => (
                      <tr key={c.id}>
                        <td className={tdCls}>
                          <Link className={linkClass} href={`/dashboard/credentials/${encodeURIComponent(c.id)}`}>
                            {c.credentialNumber}
                          </Link>
                        </td>
                        <td className={tdCls}>{c.type.name}</td>
                        <td className={tdCls}>
                          <StatusChip status={c.status} />
                        </td>
                        <td className={tdCls}>{formatDate(c.issuedAt)}</td>
                        <td className={tdCls}>{formatDate(c.expiresAt)}</td>
                        <td className={tdCls}>
                          {!left && linkable(c.storedStatus) && !h.archivedAt && !erased && (
                            <Btn onClick={() => setLinkFor({ id: c.id, number: c.credentialNumber })}>Send a new link</Btn>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
            )}
          </Card>

          <Card title="History">
            {h.history.length === 0 ? (
              <p className="text-sm">Nothing recorded yet.</p>
            ) : (
              <ol className="space-y-2 text-sm">
                {h.history.map((e, i) => {
                  const reason = historyReason(e.details);
                  return (
                    <li key={`${e.at}-${i}`} className="border-b border-line pb-2">
                      <p className="font-semibold text-ink">{historyLabel(e.action)}</p>
                      <p className="text-muted">
                        <RelativeTime iso={e.at} />
                        {e.actorName ? ` by ${e.actorName}` : ''}
                      </p>
                      {reason && <p className="text-ink">Reason: {reason}</p>}
                    </li>
                  );
                })}
              </ol>
            )}
          </Card>

          {!erased && <EraseDangerZone onErase={() => setErasing(true)} />}

          {erasing && h.fullName && (
            <EraseHolderDialog
              holder={{ id: h.id, fullName: h.fullName, credentials: h.credentials }}
              onClose={() => setErasing(false)}
              onErased={(r) => {
                setErasing(false);
                setEditing(false);
                setActionError(null);
                setNotice(eraseDoneText(r));
                reload();
              }}
            />
          )}

          <ConfirmDialog
            open={linkFor !== null}
            title="Send a new link?"
            confirmLabel="Send new link"
            busy={busy}
            onConfirm={() => void sendLink()}
            onCancel={() => setLinkFor(null)}
          >
            <p>{NEW_LINK_WARNING}</p>
          </ConfirmDialog>
        </>
      )}
    </>
  );
}
