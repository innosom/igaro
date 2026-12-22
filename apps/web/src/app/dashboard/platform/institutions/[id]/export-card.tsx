'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import {
  EXPORT_CONFIRM_TEXT,
  POLL_MAX,
  POLL_MS,
  countsText,
  downloadExport,
  exportProblem,
  failText,
  fetchExportStatus,
  formatBytes,
  requestExport,
  saveViaLink,
  type ExportProblem,
  type ExportStatus,
} from '@/lib/export';
import { RelativeTime } from '@/components/relative-time';
import { Btn, Card } from '@/components/dash';
import { Alert } from '@/components/ui';
import { ConfirmDialog } from '@/components/studio/modal';

/** What the card shows. `null` status means no export has been requested from this browser yet. */
export function ExportPanel(props: {
  status: ExportStatus | null;
  problem: ExportProblem | null;
  busy: boolean;
  downloading: boolean;
  onExport: () => void;
  onDownload: () => void;
}) {
  const { status: s, problem, busy, downloading } = props;
  const waiting = busy || s?.status === 'QUEUED';
  return (
    <Card title="Data export">
      <p className="mb-3 text-sm">
        A full copy of this institution’s data as one ZIP file. Only the platform admin can make it. It goes to the institution’s named contact.
      </p>
      {problem && <Alert kind="error">{problem.text}</Alert>}
      <div data-export-status={s?.status ?? 'NONE'} aria-live="polite" className="mb-3 text-sm">
        {s?.status === 'QUEUED' && (
          <p>
            <strong className="text-ink">Queued.</strong> The export is being prepared. This page checks again every few seconds.
          </p>
        )}
        {s?.status === 'READY' && (
          <div>
            <p>
              <strong className="text-ink">Ready.</strong> <span className="break-all">{s.fileName}</span>
            </p>
            <dl className="mt-2 space-y-1">
              {s.bytes !== undefined && (
                <div>
                  <dt className="inline font-medium text-ink">Size: </dt>
                  <dd className="inline">{formatBytes(s.bytes)}</dd>
                </div>
              )}
              {s.sha256 && (
                <div>
                  <dt className="font-medium text-ink">SHA-256 fingerprint</dt>
                  <dd>
                    <code className="break-all text-xs">{s.sha256}</code>
                  </dd>
                </div>
              )}
              {s.counts && Object.keys(s.counts).length > 0 && (
                <div>
                  <dt className="inline font-medium text-ink">Contains: </dt>
                  <dd className="inline break-words">{countsText(s.counts)}</dd>
                </div>
              )}
              {s.generatedAt && (
                <div>
                  <dt className="inline font-medium text-ink">Made: </dt>
                  <dd className="inline">
                    <RelativeTime iso={s.generatedAt} />
                  </dd>
                </div>
              )}
              {s.expiresAt && (
                <div>
                  <dt className="inline font-medium text-ink">Expires: </dt>
                  <dd className="inline">
                    <RelativeTime iso={s.expiresAt} />
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}
        {s?.status === 'FAILED' && (
          <p>
            <strong className="text-ink">Failed.</strong> {failText(s.code)}
          </p>
        )}
        {s?.status === 'EXPIRED' && (
          <p>
            <strong className="text-ink">Expired.</strong> The file was removed after 7 days. Start a new export if it is still needed.
          </p>
        )}
        {!s && <p className="text-muted">No export has been requested from this browser.</p>}
      </div>
      <div className="flex flex-wrap gap-3 [&>button]:max-sm:min-h-11 [&>button]:max-sm:w-full">
        <Btn kind="primary" onClick={props.onExport} disabled={waiting}>
          {busy ? 'Requesting...' : 'Export all data'}
        </Btn>
        {s?.status === 'READY' && (
          <Btn kind="secondary" onClick={props.onDownload} disabled={downloading}>
            {downloading ? 'Preparing...' : 'Download'}
          </Btn>
        )}
      </div>
    </Card>
  );
}

export function ExportConfirm({ open, name, busy, onConfirm, onCancel }: { open: boolean; name: string; busy?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog open={open} title={`Export all data for ${name}?`} confirmLabel="Export all data" busy={busy} onConfirm={onConfirm} onCancel={onCancel}>
      <p className="break-words text-sm">{EXPORT_CONFIRM_TEXT}</p>
    </ConfirmDialog>
  );
}

const storeKey = (id: string) => `igaro-export:${id}`;

export function ExportCard({ institutionId, name }: { institutionId: string; name: string }) {
  const [status, setStatus] = useState<ExportStatus | null>(null);
  const [problem, setProblem] = useState<ExportProblem | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [exportId, setExportId] = useState<string | null>(null);
  const polls = useRef(0);

  // An export id is not a secret; it only lets this tab show the status again after a reload.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storeKey(institutionId));
      if (saved) setExportId(saved);
    } catch {
      /* storage unavailable: the card just starts empty */
    }
  }, [institutionId]);

  const refresh = useCallback(
    async (eid: string) => {
      try {
        setStatus(await fetchExportStatus(api, institutionId, eid));
        setProblem(null);
      } catch (e) {
        const p = exportProblem(e);
        setProblem(p);
        if (p.text.startsWith('That export')) {
          setExportId(null);
          try {
            sessionStorage.removeItem(storeKey(institutionId));
          } catch {
            /* storage unavailable */
          }
        }
      }
    },
    [institutionId],
  );

  useEffect(() => {
    if (!exportId) return;
    void refresh(exportId);
  }, [exportId, refresh]);

  useEffect(() => {
    if (!exportId || status?.status !== 'QUEUED' || status.exportId !== exportId) return;
    if (polls.current >= POLL_MAX) return;
    const t = setTimeout(() => {
      polls.current += 1;
      void refresh(exportId);
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [exportId, status, refresh]);

  async function start() {
    setConfirm(false);
    setBusy(true);
    setProblem(null);
    try {
      const r = await requestExport(api, institutionId);
      if (!r.queued) {
        setProblem({ kind: 'not-queued', text: 'The export was saved but could not be queued. Press “Export all data” again.' });
        return;
      }
      polls.current = 0;
      try {
        sessionStorage.setItem(storeKey(institutionId), r.exportId);
      } catch {
        /* ignore */
      }
      setStatus({ exportId: r.exportId, status: 'QUEUED' });
      setExportId(r.exportId);
    } catch (e) {
      setProblem(exportProblem(e));
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    if (!exportId) return;
    setDownloading(true);
    setProblem(null);
    try {
      await downloadExport(api, institutionId, exportId, saveViaLink);
    } catch (e) {
      const p = exportProblem(e);
      setProblem(p);
      void refresh(exportId);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <ExportPanel status={status} problem={problem} busy={busy} downloading={downloading} onExport={() => setConfirm(true)} onDownload={() => void download()} />
      <ExportConfirm open={confirm} name={name} busy={busy} onConfirm={() => void start()} onCancel={() => setConfirm(false)} />
    </>
  );
}
