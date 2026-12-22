'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, describeError } from '@/lib/api';
import type { InstitutionAdmin, InstitutionDetail } from '@/lib/platform';
import { Btn, Loading, useLoad } from '@/components/dash';
import { Alert, linkClass } from '@/components/ui';
import { ReactivateDialog, RenameDialog, SuspendDialog } from '../../status-dialogs';
import { ExportCard } from './export-card';
import { AdminsCard, HistoryCard, KeyCard, Toast, TitleRow } from './detail-parts';

export function InstitutionDetailView() {
  const { id } = useParams<{ id: string }>();
  const load = useCallback(() => api.get<InstitutionDetail>(`/institutions/${encodeURIComponent(id)}`), [id]);
  const { data, error, loading, reload } = useLoad(load);

  const [toast, setToast] = useState<{ message: string; kind: 'success' | 'warn' } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resendBusy, setResendBusy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'suspend' | 'reactivate' | 'rename' | null>(null);
  const [newName, setNewName] = useState('');
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  async function resend(adminId: string) {
    setResendBusy(adminId);
    setActionError(null);
    try {
      const res = await api.post<{ admin: InstitutionAdmin; inviteQueued: boolean }>(
        `/institutions/${encodeURIComponent(id)}/admins/${encodeURIComponent(adminId)}/resend-invite`,
        {},
      );
      setToast(
        res.inviteQueued
          ? { message: `A new invite was sent to ${res.admin.email}. The earlier link no longer works.`, kind: 'success' }
          : { message: `A new invite was created for ${res.admin.email}, but the email could not be queued. Try again shortly.`, kind: 'warn' },
      );
      reload();
    } catch (e) {
      setActionError(describeError(e));
    } finally {
      setResendBusy(null);
    }
  }

  async function setStatus(status: 'ACTIVE' | 'SUSPENDED') {
    setBusy(true);
    setActionError(null);
    try {
      await api.patch(`/institutions/${encodeURIComponent(id)}/status`, status === 'SUSPENDED' ? { status, reason: reason.trim() } : { status });
      setToast({ message: status === 'SUSPENDED' ? 'Institution suspended.' : 'Institution reactivated.', kind: 'success' });
      setDialog(null);
      setReason('');
      setTyped('');
      reload();
    } catch (e) {
      setActionError(describeError(e));
      setDialog(null);
    } finally {
      setBusy(false);
    }
  }

  async function rename() {
    setBusy(true);
    setActionError(null);
    try {
      const out = await api.patch<{ name: string }>(`/institutions/${encodeURIComponent(id)}`, { name: newName.trim() });
      setToast({ message: `Renamed to ${out.name}. Cards are being redrawn.`, kind: 'success' });
      setDialog(null);
      setNewName('');
      reload();
    } catch (e) {
      setActionError(describeError(e));
      setDialog(null);
    } finally {
      setBusy(false);
    }
  }

  const back = (
    <p className="mb-3">
      <Link href="/dashboard/platform" className={`${linkClass} inline-flex min-h-11 items-center`}>
        <span aria-hidden="true">←&nbsp;</span>Back to institutions
      </Link>
    </p>
  );

  if (!data) {
    return (
      <>
        {back}
        <Loading error={error} loading={loading} />
      </>
    );
  }

  const suspended = data.status === 'SUSPENDED';
  return (
    <>
      {back}
      <TitleRow name={data.name} status={data.status} slug={data.slug} />
      {actionError && <Alert kind="error">{actionError}</Alert>}
      <AdminsCard admins={data.admins} busyId={resendBusy} onResend={(a) => void resend(a)} />
      <KeyCard keys={data.keys} activeKid={data.activeKid} />
      <HistoryCard detail={data} />
      <ExportCard institutionId={data.id} name={data.name} />
      <div className="mb-6 flex flex-wrap gap-3 [&>button]:min-h-11">
        <Btn
          kind="secondary"
          onClick={() => {
            setNewName(data.name);
            setDialog('rename');
          }}
        >
          Rename
        </Btn>
        {suspended ? (
          <Btn kind="secondary" onClick={() => setDialog('reactivate')}>
            Reactivate institution
          </Btn>
        ) : (
          <Btn
            kind="danger"
            onClick={() => {
              setReason('');
              setTyped('');
              setDialog('suspend');
            }}
          >
            Suspend institution
          </Btn>
        )}
      </div>
      <SuspendDialog
        open={dialog === 'suspend'}
        name={data.name}
        slug={data.slug}
        reason={reason}
        typed={typed}
        busy={busy}
        onReason={setReason}
        onTyped={setTyped}
        onConfirm={() => void setStatus('SUSPENDED')}
        onCancel={() => setDialog(null)}
      />
      <RenameDialog open={dialog === 'rename'} oldName={data.name} value={newName} busy={busy} onValue={setNewName} onConfirm={() => void rename()} onCancel={() => setDialog(null)} />
      <ReactivateDialog open={dialog === 'reactivate'} name={data.name} busy={busy} onConfirm={() => void setStatus('ACTIVE')} onCancel={() => setDialog(null)} />
      {toast && <Toast message={toast.message} kind={toast.kind} onClose={() => setToast(null)} />}
    </>
  );
}
