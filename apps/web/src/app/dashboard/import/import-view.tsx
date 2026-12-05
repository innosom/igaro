'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { ApiError, api, describeError } from '@/lib/api';
import {
  POLL_INTERVAL_MS,
  ROW_CAP,
  countCsvRows,
  examplePhotoName,
  fileSummary,
  filterRows,
  formatWhen,
  hasProblems,
  historyRows,
  importButton,
  importQuery,
  initials,
  isTerminalStatus,
  isXlsx,
  leftOutNote,
  previewFromErrorBody,
  problemsFileName,
  progressPercent,
  resultSummary,
  rowIdentity,
  rowStatus,
  stepStates,
  tabLabels,
  templateColumns,
  templateFileName,
  templatePath,
  tiles,
  validateSheetFile,
  validateZipFile,
  type HistoryItem,
  type ImportBatch,
  type ImportPreview,
  type Phase,
  type PreviewRow,
  type Tab,
} from '@/lib/import';
import { openPhotoZip, photoBytes, type PhotoZip } from '@/lib/zip-reader';
import type { CredentialType } from '@/lib/dash-types';
import { Btn, Card, PageTitle, Select } from '@/components/dash';
import { Icon, type AnyIcon } from '@/components/icons';
import { Alert, linkClass } from '@/components/ui';

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ImportView() {
  const [types, setTypes] = useState<CredentialType[] | null>(null);
  const [typesError, setTypesError] = useState<string | null>(null);
  const [typeCode, setTypeCode] = useState('');
  const [exampleId, setExampleId] = useState<string | null>(null);
  const [sheet, setSheet] = useState<File | null>(null);
  const [sheetRows, setSheetRows] = useState<number | null>(null);
  const [zip, setZip] = useState<File | null>(null);
  const [photoZip, setPhotoZip] = useState<PhotoZip | null>(null);
  const [sheetError, setSheetError] = useState<string | undefined>();
  const [zipError, setZipError] = useState<string | undefined>();
  const [createMissing, setCreateMissing] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [batch, setBatch] = useState<ImportBatch | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);

  useEffect(() => {
    let live = true;
    api
      .get<{ items: CredentialType[] }>('/credential-types')
      .then((r) => {
        if (!live) return;
        setTypes(r.items);
        setTypeCode((c) => c || r.items[0]?.code || '');
      })
      .catch((e) => live && setTypesError(describeError(e)));
    api
      .get<{ items: { externalId: string | null }[] }>('/holders?limit=1')
      .then((r) => live && setExampleId(r.items?.[0]?.externalId ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  // Poll the batch until it is terminal. A failed poll stops the loop; "Refresh" resumes it.
  useEffect(() => {
    if (!batchId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const b = await api.get<ImportBatch>(`/credentials/import/${encodeURIComponent(batchId!)}`);
        if (!live) return;
        setBatch(b);
        setPollError(null);
        if (isTerminalStatus(b.status)) setHistoryTick((t) => t + 1);
        else timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
      } catch (e) {
        if (live) setPollError(describeError(e));
      }
    }
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [batchId, pollTick]);

  const type = types?.find((t) => t.code === typeCode);
  const phase: Phase = batchId ? (batch && isTerminalStatus(batch.status) ? 'done' : 'running') : preview ? 'checked' : 'files';

  function clearResult() {
    setPreview(null);
    setError(null);
    setTab('all');
  }

  function pickSheet(f: File | null) {
    setSheet(f);
    setSheetRows(null);
    setSheetError(f ? validateSheetFile(f) : undefined);
    clearResult();
    if (f && !validateSheetFile(f) && !isXlsx(f.name)) {
      void f.text().then((t) => setSheetRows(countCsvRows(t))).catch(() => undefined);
    }
  }
  function pickZip(f: File | null) {
    setZip(f);
    setPhotoZip(null);
    setZipError(f ? validateZipFile(f) : undefined);
    clearResult();
    if (f && !validateZipFile(f)) void openPhotoZip(f).then(setPhotoZip);
  }

  function replaceFiles() {
    setSheet(null);
    setZip(null);
    setPhotoZip(null);
    setSheetRows(null);
    setSheetError(undefined);
    setZipError(undefined);
    clearResult();
  }

  function startOver() {
    replaceFiles();
    setBatchId(null);
    setBatch(null);
    setPollError(null);
  }

  function buildForm(): FormData {
    const form = new FormData();
    form.append('csv', sheet!);
    if (zip) form.append('photos', zip);
    return form;
  }

  async function check() {
    const se = validateSheetFile(sheet);
    const ze = validateZipFile(zip);
    setSheetError(se);
    setZipError(ze);
    if (se || ze || !sheet || !typeCode) return;
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      const p = await api.upload<ImportPreview>(
        `/credentials/import${importQuery({ dryRun: true, credentialType: typeCode, createMissingGroups: createMissing })}`,
        buildForm(),
      );
      setPreview(p);
      setTab(p.counts && p.counts.needFixing + p.counts.missingPhoto > 0 && p.counts.ready === 0 ? 'problems' : 'all');
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    if (!sheet || importButton(preview, busy).disabled) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.upload<{ batchId: string }>(
        `/credentials/import${importQuery({ dryRun: false, credentialType: typeCode, createMissingGroups: createMissing, rowsToImport: 'ready' })}`,
        buildForm(),
      );
      setBatch(null);
      setBatchId(res.batchId);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'IMPORT_VALIDATION_FAILED') {
        const p = previewFromErrorBody(e.body);
        if (p) setPreview(p);
      }
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  async function downloadTemplate(kind: 'xlsx' | 'csv') {
    if (!typeCode) return;
    setError(null);
    try {
      saveBlob(await api.getFile(templatePath(typeCode, kind)), templateFileName(typeCode, kind));
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function downloadProblems(id: string) {
    setError(null);
    try {
      const { blob, filename } = await api.postForFile(`/credentials/import/${encodeURIComponent(id)}/problems.csv`);
      saveBlob(blob, filename ?? problemsFileName(id));
    } catch (e) {
      setError(describeError(e));
    }
  }

  function viewBatch(id: string) {
    replaceFiles();
    setBatch(null);
    setBatchId(id);
    window.scrollTo?.({ top: 0 });
  }

  return (
    <>
      <PageTitle>Import credentials</PageTitle>
      <Stepper phase={phase} />

      {error && <Alert kind="error">{error}</Alert>}

      {phase === 'files' && (
        <FilesStep
          types={types}
          typesError={typesError}
          typeCode={typeCode}
          setTypeCode={(c) => {
            setTypeCode(c);
            clearResult();
          }}
          type={type}
          exampleId={exampleId}
          sheet={sheet}
          sheetRows={sheetRows}
          sheetError={sheetError}
          zip={zip}
          photoCount={photoZip?.photoCount ?? null}
          zipError={zipError}
          createMissing={createMissing}
          setCreateMissing={(v) => {
            setCreateMissing(v);
            clearResult();
          }}
          busy={busy}
          onSheet={pickSheet}
          onZip={pickZip}
          onTemplate={(k) => void downloadTemplate(k)}
          onCheck={() => void check()}
        />
      )}

      {phase === 'checked' && preview && (
        <CheckStep
          preview={preview}
          photoZip={photoZip}
          tab={tab}
          setTab={setTab}
          busy={busy}
          onReplace={replaceFiles}
          onStart={() => void start()}
        />
      )}

      {(phase === 'running' || phase === 'done') && (
        <ProgressAndResult
          phase={phase}
          batch={batch}
          pollError={pollError}
          onRefresh={() => setPollTick((t) => t + 1)}
          onProblems={(id) => void downloadProblems(id)}
          onAnother={startOver}
        />
      )}

      <PastImports tick={historyTick} onView={viewBatch} />
    </>
  );
}

// ---- progress bar ----------------------------------------------------------------------------------------------

function Stepper({ phase }: { phase: Phase }) {
  const steps = stepStates(phase);
  return (
    <nav aria-label="Import steps" className="mb-5">
      <ol className="grid grid-cols-4 gap-1 sm:gap-2">
        {steps.map((s, i) => (
          <li key={s.label} aria-current={s.state === 'current' ? 'step' : undefined} className="min-w-0">
            <div
              className={`h-1.5 rounded-full ${s.state === 'todo' ? 'bg-line' : s.state === 'done' ? 'bg-ink' : 'bg-btn-primary'}`}
              aria-hidden="true"
            />
            <p className={`mt-1 flex items-center gap-1 text-xs sm:text-sm ${s.state === 'current' ? 'font-bold text-ink' : 'text-muted'}`}>
              {s.state === 'done' ? <Icon name="verified" size={16} /> : <span aria-hidden="true">{i + 1}.</span>}
              <span className="truncate">{s.label}</span>
              <span className="sr-only">{s.state === 'done' ? ' (finished)' : s.state === 'current' ? ' (current step)' : ''}</span>
            </p>
          </li>
        ))}
      </ol>
    </nav>
  );
}

// ---- step 1 ------------------------------------------------------------------------------------------------------

function FilesStep(props: {
  types: CredentialType[] | null;
  typesError: string | null;
  typeCode: string;
  setTypeCode: (c: string) => void;
  type: CredentialType | undefined;
  exampleId: string | null;
  sheet: File | null;
  sheetRows: number | null;
  sheetError?: string;
  zip: File | null;
  photoCount: number | null;
  zipError?: string;
  createMissing: boolean;
  setCreateMissing: (v: boolean) => void;
  busy: boolean;
  onSheet: (f: File | null) => void;
  onZip: (f: File | null) => void;
  onTemplate: (k: 'xlsx' | 'csv') => void;
  onCheck: () => void;
}) {
  const cols = templateColumns(props.type);
  return (
    <>
      <Card title="What are you importing?">
        {props.typesError && <Alert kind="error">{props.typesError}</Alert>}
        {props.types && props.types.length === 0 && (
          <Alert kind="info">
            You have no credential types yet. <Link className={linkClass} href="/dashboard/types">Create one first</Link>.
          </Alert>
        )}
        {props.types && props.types.length > 0 && (
          <Select
            id="import-type"
            label="Credential type"
            value={props.typeCode}
            onChange={props.setTypeCode}
            options={props.types.map((t) => ({ value: t.code, label: t.name }))}
          />
        )}
        {props.type && (
          <>
            <p className="mb-1 text-sm font-semibold text-ink">Columns for this type</p>
            <p className="text-sm">
              <span className="font-medium">Required:</span> {cols.required.join(', ')}
            </p>
            <p className="mb-3 text-sm">
              <span className="font-medium">Optional:</span> {cols.optional.join(', ')}
            </p>
            <div className="flex flex-wrap gap-2">
              <Btn onClick={() => props.onTemplate('xlsx')}>
                <Icon name="download" size={16} className="mr-1" />
                Download Excel template
              </Btn>
              <Btn onClick={() => props.onTemplate('csv')}>
                <Icon name="download" size={16} className="mr-1" />
                CSV template
              </Btn>
            </div>
          </>
        )}
      </Card>

      <Card title="Add your files">
        <div className="grid gap-4 md:grid-cols-2">
          <DropZone
            id="import-sheet"
            title="Spreadsheet"
            icon="credentials"
            accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            prompt="Drop your spreadsheet here"
            hint="Excel (.xlsx) or CSV, up to 1,000 people."
            file={props.sheet}
            summary={props.sheet ? fileSummary(props.sheet, props.sheetRows, 'person') : ''}
            error={props.sheetError}
            disabled={props.busy}
            onFile={props.onSheet}
          />
          <DropZone
            id="import-zip"
            title="Photos (optional)"
            icon="holders"
            accept=".zip,application/zip"
            prompt="Drop your photos ZIP here"
            hint={`Name each photo by ID number, e.g. ${examplePhotoName(props.exampleId)}. Only needed for people who have no photo yet.`}
            file={props.zip}
            summary={props.zip ? fileSummary(props.zip, props.photoCount, 'photo') : ''}
            error={props.zipError}
            disabled={props.busy}
            onFile={props.onZip}
          />
        </div>

        <label className="mt-4 flex items-start gap-2 text-sm font-medium text-ink">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4"
            checked={props.createMissing}
            disabled={props.busy}
            onChange={(e) => props.setCreateMissing(e.target.checked)}
          />
          <span>
            Create missing groups
            <span className="block font-normal text-muted">
              If your spreadsheet names a group that does not exist yet, we create it for you.
            </span>
          </span>
        </label>

        <p className="mt-4 text-sm text-muted">Nothing is saved until you press Import.</p>
        <div className="mt-3">
          <Btn kind="primary" disabled={props.busy || !props.sheet || !props.typeCode} onClick={props.onCheck}>
            {props.busy ? 'Checking...' : 'Check files'}
          </Btn>
        </div>
      </Card>
    </>
  );
}

function DropZone(props: {
  id: string;
  title: string;
  icon: AnyIcon;
  accept: string;
  prompt: string;
  hint: string;
  file: File | null;
  summary: string;
  error?: string;
  disabled?: boolean;
  onFile: (f: File | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const describedBy = `${props.id}-hint${props.error ? ` ${props.id}-error` : ''}`;
  function drop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    if (props.disabled) return;
    const f = e.dataTransfer.files?.[0];
    if (f) props.onFile(f);
  }
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!props.disabled) setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
      className={`rounded-lg border-2 border-dashed p-4 text-center ${over ? 'border-btn-primary bg-subtle' : 'border-line-strong bg-panel'}`}
    >
      <Icon name={props.icon} size={28} className="mx-auto mb-2 text-ink" />
      <p className="font-semibold text-ink" id={`${props.id}-title`}>
        {props.title}
      </p>
      <p className="text-sm text-ink">{over ? 'Release to add the file' : props.prompt}</p>
      <p id={`${props.id}-hint`} className="mt-1 text-sm text-muted">
        {props.hint}
      </p>
      <input
        ref={input}
        id={props.id}
        type="file"
        accept={props.accept}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={props.disabled}
        onChange={(e) => {
          props.onFile(e.target.files?.[0] ?? null);
          e.target.value = '';
        }}
      />
      <div className="mt-3">
        <button
          type="button"
          disabled={props.disabled}
          aria-describedby={describedBy}
          onClick={() => input.current?.click()}
          className="inline-flex items-center justify-center rounded-md border border-btn-secondary-line bg-btn-secondary px-3 py-2 text-sm font-semibold text-btn-secondary-fg hover:bg-btn-secondary-hover disabled:opacity-60"
        >
          {props.file ? 'Choose a different file' : 'Choose file'}
          <span className="sr-only"> for {props.title}</span>
        </button>
      </div>
      {props.file && (
        <p className="mt-3 break-all text-sm font-medium text-ink" aria-live="polite">
          <Icon name="verified" size={16} className="mr-1 inline align-text-bottom" />
          {props.file.name}
          <span className="block font-normal text-muted">{props.summary}</span>
        </p>
      )}
      {props.error && (
        <p id={`${props.id}-error`} role="alert" className="mt-2 text-sm font-medium text-bad">
          <span aria-hidden="true">! </span>
          {props.error}
        </p>
      )}
    </div>
  );
}

// ---- step 2 ------------------------------------------------------------------------------------------------------

const toneCls = {
  neutral: 'border-line bg-panel text-ink',
  ok: 'border-ok-line bg-ok-soft text-ok',
  bad: 'border-bad-line bg-bad-soft text-bad',
  warn: 'border-warn-line bg-warn-soft text-warn',
} as const;

function CheckStep(props: {
  preview: ImportPreview;
  photoZip: PhotoZip | null;
  tab: Tab;
  setTab: (t: Tab) => void;
  busy: boolean;
  onReplace: () => void;
  onStart: () => void;
}) {
  const { preview } = props;
  const rows = filterRows(preview.rows, props.tab);
  const shown = rows.slice(0, ROW_CAP);
  const btn = importButton(preview, props.busy);
  const note = leftOutNote(preview);
  return (
    <Card title="Check the results">
      <dl className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {tiles(preview).map((t) => (
          <div key={t.label} className={`rounded-md border p-2 ${toneCls[t.tone]}`}>
            <dt className="text-xs font-medium">{t.label}</dt>
            <dd className="text-2xl font-bold">{t.value}</dd>
          </div>
        ))}
      </dl>
      {preview.warnings?.map((w, i) => (
        <Alert key={`${w.code}-${i}`} kind="info">
          {w.message}
        </Alert>
      ))}

      <div role="tablist" aria-label="Rows to show" className="mb-3 flex gap-1 border-b border-line">
        {tabLabels(preview).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`import-tab-${t.id}`}
            aria-selected={props.tab === t.id}
            aria-controls="import-rows"
            onClick={() => props.setTab(t.id)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-semibold ${
              props.tab === t.id ? 'border-btn-primary text-ink' : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div id="import-rows" role="tabpanel" aria-labelledby={`import-tab-${props.tab}`}>
        {shown.length === 0 ? (
          <p className="py-3 text-sm text-muted">No rows to show here.</p>
        ) : (
          <ul className="divide-y divide-line rounded-md border border-line" aria-label="Rows in your spreadsheet">
            <li aria-hidden="true" className="hidden grid-cols-[3rem_3rem_1.2fr_1fr_1fr_1.6fr] gap-2 bg-subtle px-2 py-2 text-xs font-semibold text-ink sm:grid">
              <span>Row</span>
              <span>Photo</span>
              <span>Name</span>
              <span>ID</span>
              <span>Group</span>
              <span>Status</span>
            </li>
            {shown.map((r) => (
              <RowItem key={r.row} r={r} zip={props.photoZip} />
            ))}
          </ul>
        )}
        {rows.length > shown.length && (
          <p className="mt-1 text-xs text-muted">
            Showing the first {shown.length} of {rows.length} rows.
          </p>
        )}
      </div>

      {note && <p className="mt-3 text-sm text-ink">{note}</p>}
      {btn.reason && (
        <p id="import-reason" className="mt-3 text-sm font-medium text-bad">
          {btn.reason}
        </p>
      )}
      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Btn kind="primary" disabled={btn.disabled} onClick={props.onStart}>
          {props.busy ? 'Starting...' : btn.label}
        </Btn>
        <Btn onClick={props.onReplace}>Replace files</Btn>
        {hasProblems(preview) && <p className="self-center text-sm text-muted">After the import you can download the rows to fix.</p>}
      </div>
    </Card>
  );
}

function RowItem({ r, zip }: { r: PreviewRow; zip: PhotoZip | null }) {
  const s = rowStatus(r);
  const who = rowIdentity(r);
  const tone = s.kind === 'ready' ? 'text-ok' : s.kind === 'photo' ? 'text-warn' : 'text-bad';
  const icon: AnyIcon = s.kind === 'ready' ? 'verified' : s.kind === 'photo' ? 'suspended' : 'revoked';
  return (
    <li className="grid grid-cols-[3.5rem_1fr] items-start gap-x-3 gap-y-1 px-2 py-3 sm:grid-cols-[3rem_3rem_1.2fr_1fr_1fr_1.6fr] sm:gap-2">
      <span className="text-xs text-muted sm:text-sm sm:text-ink">
        <span className="sm:hidden">Row </span>
        {r.line ?? r.row}
      </span>
      <span className="row-span-3 col-start-1 row-start-2 sm:col-start-auto sm:row-span-1 sm:row-start-auto">
        <Thumb zip={zip} file={r.photoFile ?? null} name={who.name} />
      </span>
      <span className="col-start-2 font-semibold text-ink sm:col-start-auto sm:font-medium">{who.name}</span>
      <span className="col-start-2 text-sm text-muted sm:col-start-auto sm:text-ink">
        <span className="sm:hidden">ID: </span>
        {who.id}
      </span>
      <span className="col-start-2 text-sm text-muted sm:col-start-auto sm:text-ink">
        <span className="sm:hidden">Group: </span>
        {r.group || 'None'}
      </span>
      <span className={`col-start-2 text-sm font-medium sm:col-start-auto ${tone}`}>
        <Icon name={icon} size={16} className="mr-1 inline align-text-bottom" />
        {s.label}
        {s.kind !== 'ready' && <span className="block font-normal text-ink">{s.message}</span>}
      </span>
    </li>
  );
}

/** Photo from the ZIP, read in this browser only; an initials placeholder when it cannot be read. */
function Thumb({ zip, file, name }: { zip: PhotoZip | null; file: string | null; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!zip || !file) return;
    let live = true;
    let made: string | null = null;
    void photoBytes(zip, file).then((bytes) => {
      if (!live || !bytes) return;
      made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
      setUrl(made);
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [zip, file]);
  if (url) {
    return <img src={url} alt="" width={40} height={40} className="h-10 w-10 rounded-full border border-line object-cover" />;
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-subtle text-xs font-bold text-ink"
    >
      {initials(name)}
    </span>
  );
}

// ---- steps 3 and 4 -------------------------------------------------------------------------------------------------

function ProgressAndResult(props: {
  phase: Phase;
  batch: ImportBatch | null;
  pollError: string | null;
  onRefresh: () => void;
  onProblems: (id: string) => void;
  onAnother: () => void;
}) {
  const { batch } = props;
  if (props.phase === 'running') {
    const pct = progressPercent(batch);
    return (
      <Card title="Importing">
        {props.pollError && <Alert kind="error">{props.pollError}</Alert>}
        {!batch && !props.pollError && <p className="text-sm">Loading...</p>}
        {batch && (
          <>
            <div
              role="progressbar"
              aria-label="Import progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              className="h-3 w-full overflow-hidden rounded-full bg-line"
            >
              <div className="h-full bg-btn-primary" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-2 text-sm text-ink" aria-live="polite">
              {pct}% done: {batch.importedRows} of {batch.totalRows} credentials issued.
            </p>
          </>
        )}
        <p className="mt-2 text-sm text-muted">You can leave this page. The import keeps going, and you will find it under Past imports.</p>
        <div className="mt-4">
          <Btn onClick={props.onRefresh}>Refresh</Btn>
        </div>
      </Card>
    );
  }
  if (!batch) return null;
  const r = resultSummary(batch);
  return (
    <Card title="Import finished">
      <Alert kind={r.tone === 'ok' ? 'success' : r.tone === 'warn' ? 'warn' : 'error'}>{r.headline}</Alert>
      <dl className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div className={`rounded-md border p-2 ${toneCls.ok}`}>
          <dt className="text-xs font-medium">Issued</dt>
          <dd className="text-2xl font-bold">{r.issued}</dd>
        </div>
        <div className={`rounded-md border p-2 ${r.notImported ? toneCls.warn : toneCls.neutral}`}>
          <dt className="text-xs font-medium">Not imported</dt>
          <dd className="text-2xl font-bold">{r.notImported}</dd>
        </div>
        <div className={`rounded-md border p-2 ${toneCls.neutral}`}>
          <dt className="text-xs font-medium">Rows in file</dt>
          <dd className="text-2xl font-bold">{batch.totalRows}</dd>
        </div>
      </dl>
      <ul className="mb-4 space-y-1 text-sm">
        <li>
          <Link className={linkClass} href="/dashboard/credentials">
            See the issued credentials
          </Link>
        </li>
        <li>
          <Link className={linkClass} href="/dashboard/holders">
            See the people and groups
          </Link>
        </li>
      </ul>
      <div className="flex flex-col gap-2 sm:flex-row">
        {r.hasProblems && <Btn onClick={() => props.onProblems(batch.id)}>Download rows to fix</Btn>}
        <Btn kind="primary" onClick={props.onAnother}>
          Import another file
        </Btn>
      </div>
    </Card>
  );
}

// ---- past imports ---------------------------------------------------------------------------------------------------

function PastImports({ tick, onView }: { tick: number; onView: (id: string) => void }) {
  const load = useCallback(() => {
    void tick;
    return api.get<{ items: HistoryItem[] }>('/credentials/import?limit=10');
  }, [tick]);
  const [data, setData] = useState<HistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    load()
      .then((r) => live && (setData(r.items), setError(null)))
      .catch((e) => live && setError(describeError(e)));
    return () => {
      live = false;
    };
  }, [load]);
  const list = data ? historyRows(data) : [];
  return (
    <Card title="Past imports">
      {error && <Alert kind="error">{error}</Alert>}
      {!data && !error && <p className="text-sm text-muted">Loading...</p>}
      {data && list.length === 0 && <p className="text-sm text-muted">No imports yet.</p>}
      {list.length > 0 && (
        <ul className="divide-y divide-line">
          {list.map((h) => (
            <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="min-w-0">
                <p className="break-all font-medium text-ink">{h.filename}</p>
                <p className="text-sm text-muted">
                  {formatWhen(h.createdAt)}
                  {h.by ? `, ${h.by}` : ''}
                </p>
                <p className="text-sm text-ink">
                  <span className="font-medium">{h.statusLabel}</span>: {h.issued} of {h.total} issued
                  {h.notImported > 0 ? `, ${h.notImported} not imported` : ''}
                </p>
              </div>
              <Btn onClick={() => onView(h.id)}>
                View<span className="sr-only"> import {h.filename}</span>
              </Btn>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
