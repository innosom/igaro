'use client';

import { useState } from 'react';
import { type Canvas, type CardData, type CardTheme, type Issue, type Kind, type Template } from '@igaro/card-design/browser';
import { Btn, Card } from '@/components/dash';
import { Alert } from '@/components/ui';
import {
  ACCEPTED_BACKGROUND_TYPES,
  BACKGROUND_ACCEPT,
  checkUploadFile,
  elementLabel,
  isQrIssue,
  issueText,
  layoutsFor,
  rejectionText,
  type AssetView,
} from '@/lib/studio';
import { assetImageUrl, previewImageUrl, startPreview, studioErrorText, uploadAsset, waitForAsset, waitForPreview } from '@/lib/studio-api';
import { describeError } from '@/lib/api';
import { DesignCanvas } from './design-canvas';
import { DropZone } from './drop-zone';

const noop = () => undefined;

/** Findings of the design, QR problems first. Each one selects its element so it can be fixed straight away. */
export function ProblemList(props: { issues: readonly Issue[]; template: Template; onSelect: (id: string) => void }) {
  if (props.issues.length === 0) return null;
  const sorted = [...props.issues].sort((a, b) => Number(isQrIssue(b.code)) - Number(isQrIssue(a.code)));
  const find = (id?: string) => [...props.template.front.elements, ...(props.template.back?.elements ?? [])].find((e) => e.id === id);
  return (
    <section aria-labelledby="problems-h" className="mb-4 rounded-md border-l-4 border-bad-line bg-bad-soft p-3 text-bad">
      <h3 id="problems-h" className="mb-1 text-base font-bold">
        Fix these before you publish ({sorted.length})
      </h3>
      <ul className="space-y-1 text-sm">
        {sorted.map((i, n) => {
          const el = find(i.elementId);
          return (
            <li key={`${i.path}|${i.code}|${n}`}>
              <span aria-hidden="true">! </span>
              {isQrIssue(i.code) && <strong>QR code: </strong>}
              {issueText(i.code)}{' '}
              {el && i.elementId && (
                <button type="button" className="font-medium underline underline-offset-2" onClick={() => props.onSelect(i.elementId!)}>
                  Select {elementLabel(el).toLowerCase()}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Background image for one side: upload (drag and drop), reuse an earlier upload, remove. */
export function BackgroundCard(props: {
  canvas: Canvas;
  currentId: string | null;
  assets: readonly AssetView[];
  sideName: string;
  onChoose: (id: string | null) => void;
  onUploaded: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const usable = props.assets.filter((a) => a.purpose === 'BACKGROUND' && a.status === 'READY' && a.canvas === props.canvas);
  const pending = props.assets.filter((a) => a.purpose === 'BACKGROUND' && a.status === 'PROCESSING').length;

  async function upload(file: File) {
    const early = checkUploadFile(file, 'BACKGROUND');
    setNotice(null);
    if (early) {
      setError(early);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const a = await uploadAsset(file, 'BACKGROUND', props.canvas);
      const done = await waitForAsset(a.id);
      if (done.status !== 'READY') {
        setError(rejectionText(done.rejectionCode));
      } else {
        setNotice('Background ready. It is placed behind the elements. Save the draft to keep it.');
        props.onChoose(done.id);
      }
      props.onUploaded();
    } catch (err) {
      setError(studioErrorText(err) ?? describeError(err));
      props.onUploaded();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={`Background (${props.sideName})`}>
      {error && <Alert kind="error">{error}</Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}
      <DropZone label="Upload a background design" accept={BACKGROUND_ACCEPT} types={ACCEPTED_BACKGROUND_TYPES} busy={busy} disabled={busy} onFile={(f) => void upload(f)} />
      <p className="mb-3 text-sm text-muted">
        Made in Canva, Illustrator, Word or Photoshop? Export as PDF or PNG. A PDF uses its first page. Do not put a QR code in it:
        the card gets its own.
      </p>
      {pending > 0 && <p className="mb-3 text-sm">{pending} file(s) still processing.</p>}
      {usable.length > 0 && (
        <div className="mb-3">
          <label htmlFor="bg-choose" className="mb-1 block text-sm font-medium text-ink">
            Or use an earlier upload
          </label>
          <select
            id="bg-choose"
            value={props.currentId ?? ''}
            onChange={(e) => props.onChoose(e.target.value || null)}
            className="block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink max-sm:min-h-11"
          >
            <option value="">No background image</option>
            {usable.map((a) => (
              <option key={a.id} value={a.id}>
                {(a.originalFilename ?? 'Design file') + ' (' + a.sourceType + ', ' + a.createdAt.slice(0, 10) + ')'}
              </option>
            ))}
          </select>
        </div>
      )}
      {props.currentId && (
        <div className="flex flex-wrap items-center gap-3">
          <img src={assetImageUrl(props.currentId)} alt={`Background of the ${props.sideName}`} className="h-16 w-auto rounded border border-line" />
          <Btn onClick={() => props.onChoose(null)}>Remove background</Btn>
        </div>
      )}
      <p className="mt-3 text-sm text-muted">
        Text over a picture needs enough contrast. It is checked when you save the draft, and a failure blocks publishing.
      </p>
    </Card>
  );
}

/** The three built-in starting layouts of a kind, as small live previews. */
export function LayoutPicker(props: {
  kind: Kind;
  theme: CardTheme;
  data: CardData;
  currentCanvas?: Canvas;
  onPick: (id: string) => void;
  heading: string;
}) {
  return (
    <Card title={props.heading}>
      <ul className="grid gap-4 sm:grid-cols-3">
        {layoutsFor(props.kind).map((l) => (
          <li key={l.id} className="rounded-md border border-line p-2">
            <DesignCanvas
              template={l.template}
              builtInId={l.id}
              side="front"
              theme={props.theme}
              data={props.data}
              selectedId={null}
              onSelect={noop}
              onBox={noop}
              grid={0}
              snapGuides={false}
              showGrid={false}
              showSafe={false}
              showBleed={false}
              flaggedIds={new Set()}
              backgroundUrl={null}
              logoUrl={null}
              logoDarkUrl={null}
              readOnly
              pxPerMm={2}
            />
            <p className="mt-2 text-sm font-semibold text-ink">{l.name}</p>
            <p className="mb-2 text-sm text-muted">{l.canvas.includes('PORTRAIT') ? 'Portrait' : 'Landscape'}</p>
            <Btn onClick={() => props.onPick(l.id)}>Use {l.name.toLowerCase()} layout</Btn>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Exact render by the worker with sample data (POST /institution/card-designs/preview). */
export function ExactPreview(props: { kind: Kind; credentialTypeId: string | null; template: Template; disabled: boolean }) {
  const [state, setState] = useState<{ id: string; back: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    setState(null);
    try {
      const id = await startPreview({ kind: props.kind, ...(props.credentialTypeId ? { credentialTypeId: props.credentialTypeId } : {}), template: props.template });
      const p = await waitForPreview(id);
      if (p.status !== 'READY') setError('The preview could not be made. Try again in a minute.');
      else setState({ id, back: Boolean(p.back) });
    } catch (err) {
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Exact preview">
      <p className="mb-3 text-sm text-muted">
        The picture above is a fast approximation. This makes the real image with sample data, exactly as the card or certificate
        will be drawn. It is marked "SAMPLE - NOT VALID" and its QR code does not verify.
      </p>
      <Btn onClick={() => void run()} disabled={busy || props.disabled}>
        {busy ? 'Making preview...' : 'Make exact preview'}
      </Btn>
      {props.disabled && <p className="mt-2 text-sm text-muted">Fix the problems in the design to make a preview.</p>}
      {error && (
        <p role="alert" className="mt-2 text-sm font-medium text-bad">
          <span aria-hidden="true">! </span>
          {error}
        </p>
      )}
      {state && (
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <figure>
            <img src={previewImageUrl(state.id, 'front')} alt="Exact preview of the front, with sample data" className="h-auto w-full rounded border border-line" />
            <figcaption className="mt-1 text-sm text-muted">Front</figcaption>
          </figure>
          {state.back && (
            <figure>
              <img src={previewImageUrl(state.id, 'back')} alt="Exact preview of the back, with sample data" className="h-auto w-full rounded border border-line" />
              <figcaption className="mt-1 text-sm text-muted">Back</figcaption>
            </figure>
          )}
        </div>
      )}
    </Card>
  );
}
