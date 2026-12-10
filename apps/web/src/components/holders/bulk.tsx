'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { buildAttributes, dateToIso } from '@/lib/dashboard';
import { holderLabel } from '@/lib/erasure';
import type { CredentialType, HolderGroup } from '@/lib/dash-types';
import {
  NEW_LINK_WARNING,
  duplicateJobId,
  holderErrorText,
  idempotencyHeaders,
  jobPercent,
  jobSummary,
  pollJob,
  reasonText,
  selectionText,
  type BulkJob,
} from '@/lib/holders';
import { Btn, Loading, Select, tableCls, tdCls, thCls, useLoad } from '@/components/dash';
import { AttributeFields } from '@/components/attribute-fields';
import { Alert, Field } from '@/components/ui';
import { Icon } from '@/components/icons';
import { Dialog } from './dialog';

/** The bar that appears when rows are selected. Sticks to the bottom of the screen, so it is reachable on a phone. */
export function BulkBar(props: {
  count: number;
  archivedView: boolean;
  onIssue: () => void;
  onMove: () => void;
  onLinks: () => void;
  onClear: () => void;
}) {
  if (props.count === 0) return null;
  return (
    <div
      role="region"
      aria-label="Actions for selected holders"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line-strong bg-panel p-3 shadow-[0_-2px_8px_rgba(0,0,0,0.15)]"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2">
        <p className="mr-auto text-sm font-semibold text-ink" aria-live="polite">
          {selectionText(props.count)}
        </p>
        {!props.archivedView && (
          <>
            <Btn kind="primary" onClick={props.onIssue}>
              <Icon name="issue" size={16} className="mr-1.5" />
              Issue a credential to all
            </Btn>
            <Btn onClick={props.onLinks}>Send new links</Btn>
          </>
        )}
        <Btn onClick={props.onMove}>Move to group</Btn>
        <Btn onClick={props.onClear}>Clear selection</Btn>
      </div>
    </div>
  );
}

/** Progress and per-holder results of a bulk job. Names are shown as text. */
export function JobProgress(props: { jobId: string; onDone?: () => void }) {
  const [job, setJob] = useState<BulkJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const { onDone } = props;

  useEffect(() => {
    const signal = { stopped: false };
    setError(null);
    pollJob(api, props.jobId, setJob, { signal })
      .then((j) => {
        if (j && !signal.stopped) onDone?.();
      })
      .catch((e) => !signal.stopped && setError(holderErrorText(e)));
    return () => {
      signal.stopped = true;
    };
  }, [props.jobId, tick, onDone]);

  const pct = job ? jobPercent(job) : 0;
  return (
    <div>
      {error && <Alert kind="error">{error}</Alert>}
      {!job && !error && <p className="text-sm text-muted">Starting...</p>}
      {job && (
        <>
          <p className="mb-1 text-sm font-semibold text-ink" aria-live="polite">
            {job.status === 'COMPLETED' ? 'Finished: ' : job.status === 'FAILED' ? 'The job failed: ' : 'Working: '}
            {jobSummary(job)}
          </p>
          {/* A native progress element: no inline style (the CSP forbids it) and it has the progressbar role. */}
          <progress aria-label="Job progress" max={100} value={pct} className="mb-3 h-3 w-full accent-igaro-amber" />
          {job.status === 'FAILED' && (
            <Alert kind="error">The job did not finish. Holders already done are kept. You can start it again for the rest.</Alert>
          )}
          <div className="max-h-72 overflow-auto">
            <table className={tableCls}>
              <caption className="sr-only">Result for each holder</caption>
              <thead>
                <tr>
                  <th className={thCls}>Holder</th>
                  <th className={thCls}>Result</th>
                  <th className={thCls}>Why</th>
                </tr>
              </thead>
              <tbody>
                {job.items.map((it) => (
                  <tr key={it.holderId}>
                    <td className={tdCls}>{holderLabel(it)}</td>
                    <td className={tdCls}>
                      {it.status === 'DONE' ? 'Done' : it.status === 'SKIPPED' ? 'Skipped' : it.status === 'FAILED' ? 'Failed' : 'Waiting'}
                    </td>
                    <td className={tdCls}>{reasonText(it.reasonCode)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {error && <Btn onClick={() => setTick((t) => t + 1)}>Try again</Btn>}
    </div>
  );
}

/** Issue one credential to every selected holder: type, shared attributes, a count confirmation, then job progress. */
export function BulkIssueDialog(props: { holderIds: string[]; onClose: () => void; onFinished: () => void }) {
  const load = useCallback(() => api.get<{ items: CredentialType[] }>('/credential-types'), []);
  const types = useLoad(load);
  const [typeCode, setTypeCode] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [expires, setExpires] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [step, setStep] = useState<'form' | 'confirm' | 'job'>('form');
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const type = types.data?.items.find((t) => t.code === typeCode);
  const n = props.holderIds.length;

  function review() {
    const errs: Record<string, string> = {};
    if (!type) errs.type = 'Choose a credential type.';
    const exp = dateToIso(expires);
    if (exp === null) errs.expires = 'Use a valid date.';
    if (type) Object.assign(errs, buildAttributes(type.attributes, values).errors);
    setErrors(errs);
    if (Object.keys(errs).length === 0) setStep('confirm');
  }

  async function start() {
    if (!type) return;
    setBusy(true);
    setError(null);
    try {
      const exp = dateToIso(expires);
      // A fresh key per confirmed action: the server returns the same job if this exact request is sent twice.
      const r = await api.post<{ jobId: string }>(
        '/holders/bulk/issue',
        {
          holderIds: props.holderIds,
          credentialTypeCode: type.code,
          attributes: buildAttributes(type.attributes, values).values,
          ...(exp ? { expiresAt: exp } : {}),
        },
        idempotencyHeaders(),
      );
      setJobId(r.jobId);
      setStep('job');
    } catch (e) {
      const existing = duplicateJobId(e);
      if (existing) {
        setJobId(existing); // the same work is already queued or running: show that job
        setStep('job');
      } else {
        setError(holderErrorText(e));
        setStep('form');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Issue a credential to all" wide onClose={step === 'job' ? props.onFinished : props.onClose}>
      {step === 'form' && (
        <>
          {error && <Alert kind="error">{error}</Alert>}
          <Loading error={types.error} loading={types.loading} />
          {types.data && (
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                review();
              }}
            >
              <p className="mb-3 text-sm text-ink">{selectionText(n)}. Everyone gets the same values below.</p>
              <Select
                id="bulk-type"
                label="Credential type"
                value={typeCode}
                onChange={(v) => {
                  setTypeCode(v);
                  setValues({});
                }}
                options={[{ value: '', label: 'Choose...' }, ...types.data.items.map((t) => ({ value: t.code, label: t.name }))]}
              />
              {errors.type && <p className="-mt-3 mb-3 text-sm font-medium text-bad">! {errors.type}</p>}
              {type && (
                <>
                  <AttributeFields
                    defs={type.attributes}
                    values={values}
                    errors={errors}
                    onChange={(k, v) => setValues((p) => ({ ...p, [k]: v }))}
                  />
                  <Field id="bulk-expires" label="Expiry date (optional)" type="date" value={expires} onChange={setExpires} error={errors.expires} />
                </>
              )}
              <Btn type="submit" kind="primary">
                Review
              </Btn>
            </form>
          )}
        </>
      )}
      {step === 'confirm' && type && (
        <>
          <p className="mb-2 text-base text-ink">
            Issue <strong>{n}</strong> {type.name} {n === 1 ? 'credential' : 'credentials'}? Each one is signed and cannot be edited afterwards.
          </p>
          <p className="mb-4 text-sm text-muted">
            Archived holders are skipped{type.kind === 'ID_CARD' ? ', and so are holders with no photo' : ''}. You will see why for each one.
          </p>
          <div className="flex gap-2">
            <Btn kind="primary" disabled={busy} onClick={() => void start()}>
              {busy ? 'Starting...' : `Issue ${n}`}
            </Btn>
            <Btn onClick={() => setStep('form')}>Back</Btn>
          </div>
        </>
      )}
      {step === 'job' && jobId && <JobProgress jobId={jobId} />}
    </Dialog>
  );
}

/** Replace the holder link for every selected holder's active credentials, then show job progress. */
export function BulkLinksDialog(props: { holderIds: string[]; onClose: () => void; onFinished: () => void }) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = props.holderIds.length;

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ jobId: string }>('/holders/bulk/new-links', { holderIds: props.holderIds }, idempotencyHeaders());
      setJobId(r.jobId);
    } catch (e) {
      const existing = duplicateJobId(e);
      if (existing) setJobId(existing);
      else setError(holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Send new links" wide onClose={jobId ? props.onFinished : props.onClose}>
      {!jobId && (
        <>
          {error && <Alert kind="error">{error}</Alert>}
          <p className="mb-2 text-base text-ink">
            Send a new link to <strong>{n}</strong> {n === 1 ? 'holder' : 'holders'}?
          </p>
          <p className="mb-4 text-sm text-muted">{NEW_LINK_WARNING} Holders without an email address or an active credential are skipped.</p>
          <div className="flex gap-2">
            <Btn kind="primary" disabled={busy} onClick={() => void start()}>
              {busy ? 'Starting...' : 'Send new links'}
            </Btn>
            <Btn onClick={props.onClose}>Cancel</Btn>
          </div>
        </>
      )}
      {jobId && <JobProgress jobId={jobId} />}
    </Dialog>
  );
}

/** Move the selected holders to a group (or to no group). Synchronous. */
export function BulkMoveDialog(props: { holderIds: string[]; groups: HolderGroup[]; onClose: () => void; onMoved: (msg: string) => void }) {
  const [target, setTarget] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = props.holderIds.length;

  async function move() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ total: number; moved: number; unchanged: number }>('/holders/bulk/move', {
        holderIds: props.holderIds,
        groupId: target === '' ? null : target,
      });
      props.onMoved(`${r.moved} moved${r.unchanged ? `, ${r.unchanged} already there` : ''}.`);
    } catch (e) {
      setError(holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Move to group" onClose={props.onClose}>
      {error && <Alert kind="error">{error}</Alert>}
      <p className="mb-3 text-sm text-ink">{selectionText(n)}.</p>
      <Select
        id="bulk-group"
        label="Move to"
        value={target}
        onChange={setTarget}
        options={[{ value: '', label: 'No group' }, ...props.groups.map((g) => ({ value: g.id, label: g.name }))]}
      />
      <div className="flex gap-2">
        <Btn kind="primary" disabled={busy} onClick={() => void move()}>
          {busy ? 'Moving...' : `Move ${n}`}
        </Btn>
        <Btn onClick={props.onClose}>Cancel</Btn>
      </div>
    </Dialog>
  );
}
