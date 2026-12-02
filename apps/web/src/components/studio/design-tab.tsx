'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { cloneTemplate, getBuiltIn, type CardTheme, type Issue, type Kind, type Template } from '@igaro/card-design/browser';
import { ApiError, api, describeError } from '@/lib/api';
import type { CredentialType } from '@/lib/dash-types';
import {
  ALL_TYPES,
  PUBLISH_CONFIRM_TEXT,
  assetInfos,
  canvasSize,
  editorFindings,
  elementLabel,
  getSide,
  issueElementIds,
  mergeIssues,
  patchElement,
  publishGate,
  sampleCardData,
  setElementBox,
  setSideBackground,
  setSideColour,
  type AssetView,
  type DesignView,
  type EffectiveView,
  type SideName,
  type ThemeView,
} from '@/lib/studio';
import { DEFAULT_GRID, GRID_STEPS, type Box } from '@/lib/studio-geometry';
import { assetImageUrl, errorDetails, studioErrorText } from '@/lib/studio-api';
import { Btn, Card, Loading } from '@/components/dash';
import { Alert } from '@/components/ui';
import { ColourField } from './colour-field';
import { DesignCanvas } from './design-canvas';
import { BackgroundCard, ExactPreview, LayoutPicker, ProblemList } from './design-panels';
import { Inspector } from './inspector';
import { ConfirmDialog } from './modal';

interface Slot {
  draft: DesignView | null;
  published: DesignView | null;
  effective: EffectiveView;
}

type Dialog = null | 'publish' | 'revert' | 'discard' | { layout: string };

const slotMatch = (kind: Kind, typeId: string | null) => (d: DesignView) => d.kind === kind && (d.credentialTypeId ?? null) === typeId;

const KIND_WORDS: Record<Kind, { name: string; thing: string }> = {
  ID_CARD: { name: 'ID card', thing: 'card' },
  CERTIFICATE: { name: 'Certificate', thing: 'certificate' },
};

export function DesignTab({ kind, theme, institutionName, cardTitle, onDirty }: {
  kind: Kind;
  theme: ThemeView;
  institutionName: string;
  cardTitle: string | null;
  onDirty: (dirty: boolean) => void;
}) {
  const words = KIND_WORDS[kind];
  const [types, setTypes] = useState<CredentialType[]>([]);
  const [scope, setScope] = useState<string>(ALL_TYPES);
  const typeId = scope === ALL_TYPES ? null : scope;
  const [slot, setSlot] = useState<Slot | null>(null);
  const [assets, setAssets] = useState<AssetView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Editing state
  const [template, setTemplate] = useState<Template | null>(null);
  const [revision, setRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [serverIssues, setServerIssues] = useState<Issue[]>([]);
  const [side, setSide] = useState<SideName>('front');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [grid, setGrid] = useState<number>(DEFAULT_GRID);
  const [showGrid, setShowGrid] = useState(true);
  const [showSafe, setShowSafe] = useState(true);
  const [showBleed, setShowBleed] = useState(true);
  const [snapGuides, setSnapGuides] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);

  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const loadAssets = useCallback(async () => {
    try {
      const r = await api.get<{ items: AssetView[] }>('/institution/design-assets?purpose=BACKGROUND&limit=200');
      setAssets(r.items);
    } catch {
      setAssets([]);
    }
  }, []);

  const loadSlot = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const q = new URLSearchParams({ kind, limit: '200' });
      if (typeId) q.set('credentialTypeId', typeId);
      const list = await api.get<{ items: DesignView[] }>(`/institution/card-designs?${q.toString()}`);
      const mine = list.items.filter(slotMatch(kind, typeId));
      const draftItem = mine.find((d) => d.status === 'DRAFT') ?? null;
      const published = mine.find((d) => d.status === 'PUBLISHED') ?? null;
      const eq = new URLSearchParams({ kind });
      if (typeId) eq.set('credentialTypeId', typeId);
      const effective = await api.get<EffectiveView>(`/institution/card-designs/effective?${eq.toString()}`);
      const draft = draftItem ? await api.get<DesignView>(`/institution/card-designs/${draftItem.id}`) : null;
      setSlot({ draft, published, effective });
      setTemplate(draft?.template ?? null);
      setRevision(draft?.revision ?? 0);
      setServerIssues(draft?.warnings ?? []);
      setDirty(false);
      setSelectedId(null);
      setSide('front');
    } catch (err) {
      setLoadError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [kind, typeId]);

  useEffect(() => {
    api
      .get<{ items: CredentialType[] }>('/credential-types')
      .then((r) => setTypes(r.items.filter((t) => t.kind === kind)))
      .catch(() => setTypes([]));
    void loadAssets();
  }, [kind, loadAssets]);
  useEffect(() => void loadSlot(), [loadSlot]);

  const scopeType = types.find((t) => t.id === typeId) ?? null;
  const sampleType = scopeType ?? types[0] ?? null;
  const cardTheme: CardTheme = useMemo(() => ({ ...theme }), [theme]);
  const data = useMemo(
    () =>
      sampleCardData({
        institutionName,
        cardTitle,
        typeName: sampleType?.name ?? (kind === 'ID_CARD' ? 'Student ID' : 'Certificate of Achievement'),
        defs: sampleType?.attributes ?? [{ key: 'programme', label: 'Programme', type: 'string' }],
        hasLogo: theme.hasLogo,
        hasLogoDark: theme.hasLogoDark,
        verifyHost: typeof window === 'undefined' ? 'verify.example' : window.location.host,
      }),
    [institutionName, cardTitle, sampleType, kind, theme.hasLogo, theme.hasLogoDark],
  );

  const attributeKeys = scopeType ? scopeType.attributes.map((a) => a.key) : null;
  const findings = useMemo(
    () => (template ? editorFindings(template, kind, theme, assets, attributeKeys) : { save: [], publish: [] }),
    // attributeKeys is derived from scopeType
    [template, kind, theme, assets, scopeType],
  );
  const issues = mergeIssues(findings.save, findings.publish, dirty ? [] : serverIssues);
  const flagged = issueElementIds(issues);
  const gate = publishGate({ hasDraft: Boolean(slot?.draft), dirty, issues, busy });

  function edit(next: Template) {
    setTemplate(next);
    setDirty(true);
    setNotice(null);
  }

  const sideData = template ? getSide(template, side) : null;
  const selected = sideData?.elements.find((e) => e.id === selectedId) ?? null;
  const onBox = (id: string, box: Box) => template && edit(setElementBox(template, side, id, box));

  async function createDraft(from: { builtIn: string } | { designId: string }) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post<DesignView>('/institution/card-designs', { kind, ...(typeId ? { credentialTypeId: typeId } : {}), from });
      await loadSlot();
      setNotice('Draft created. Nothing changes for your holders until you publish.');
    } catch (err) {
      setError(studioErrorText(err) ?? describeError(err));
      if (studioErrorCode(err) === 'DRAFT_EXISTS') await loadSlot();
    } finally {
      setBusy(false);
    }
  }

  async function saveDraft(): Promise<boolean> {
    if (!template || !slot?.draft) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.put<DesignView>(`/institution/card-designs/${slot.draft.id}`, { template, expectedRevision: revision });
      setRevision(res.revision);
      setServerIssues(res.warnings ?? []);
      setDirty(false);
      setNotice(res.warnings?.length ? 'Draft saved. Some problems still block publishing.' : 'Draft saved.');
      return true;
    } catch (err) {
      setServerIssues(errorDetails(err));
      setError(studioErrorText(err) ?? describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    if (!slot?.draft) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/institution/card-designs/${slot.draft.id}/publish`, { expectedRevision: revision });
      setDialog(null);
      await loadSlot();
      setNotice(`Published. Your existing active ${words.thing}s are being re-made with this design.`);
    } catch (err) {
      setDialog(null);
      const d = errorDetails(err);
      if (d.length) setServerIssues(d);
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function revert() {
    setBusy(true);
    setError(null);
    try {
      await api.post('/institution/card-designs/revert', { kind, ...(typeId ? { credentialTypeId: typeId } : {}) });
      setDialog(null);
      await loadSlot();
      setNotice(`Reverted. Your existing active ${words.thing}s are being re-made with the default design.`);
    } catch (err) {
      setDialog(null);
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function discard() {
    if (!slot?.draft) return;
    setBusy(true);
    setError(null);
    try {
      await api.del(`/institution/card-designs/${slot.draft.id}`);
      setDialog(null);
      await loadSlot();
      setNotice('Draft discarded.');
    } catch (err) {
      setDialog(null);
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  function applyLayout(id: string) {
    const b = getBuiltIn(id);
    if (!b) return;
    edit(cloneTemplate(b.template));
    setSelectedId(null);
    setSide('front');
    setDialog(null);
    setNotice('Layout applied to the draft. Save the draft to keep it.');
  }

  const draftExists = Boolean(slot?.draft && template);
  const bg = sideData?.backgroundAssetId ?? null;
  const backgroundUrl = bg && assetInfos(assets).get(bg.toLowerCase())?.status === 'READY' ? assetImageUrl(bg) : null;
  const logoUrl = theme.logoAssetId ? assetImageUrl(theme.logoAssetId) : null;
  const logoDarkUrl = theme.logoDarkAssetId ? assetImageUrl(theme.logoDarkAssetId) : null;
  const sourceText = slot
    ? slot.effective.source === 'TYPE'
      ? 'a design made for this credential type'
      : slot.effective.source === 'KIND'
        ? `your published ${words.name.toLowerCase()} design`
        : 'the built-in default design'
    : '';

  return (
    <>
      <Loading error={loadError} loading={loading} />
      {notice && <Alert kind="success">{notice}</Alert>}
      {error && <Alert kind="error">{error}</Alert>}

      <Card title={`${words.name} design`}>
        <div className="flex flex-wrap items-end gap-4">
          <div className="min-w-56">
            <label htmlFor={`scope-${kind}`} className="mb-1 block text-sm font-medium text-ink">
              Applies to
            </label>
            <select
              id={`scope-${kind}`}
              value={scope}
              disabled={dirty || busy}
              onChange={(e) => setScope(e.target.value)}
              className="block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink"
            >
              <option value={ALL_TYPES}>All {words.thing} types</option>
              {types.map((t) => (
                <option key={t.id} value={t.id}>
                  Only: {t.name}
                </option>
              ))}
            </select>
            {dirty && <p className="mt-1 text-sm text-muted">Save or undo your changes to switch.</p>}
          </div>
          {slot && (
            <p className="text-sm text-ink" aria-live="polite">
              {draftExists ? (
                <>
                  Editing draft v{slot.draft!.version}. {dirty ? <strong>Unsaved changes.</strong> : 'All changes saved.'}
                </>
              ) : (
                <>Now using {sourceText}.</>
              )}
            </p>
          )}
        </div>
        {slot?.published && !draftExists && (
          <p className="mt-3 text-sm text-muted">
            Published version {slot.published.version}
            {slot.published.publishedAt ? ` on ${slot.published.publishedAt.slice(0, 10)}` : ''}.
          </p>
        )}
      </Card>

      {slot && !draftExists && (
        <>
          <Card title="Current design">
            <div className="max-w-xl">
              <DesignCanvas
                template={slot.effective.template}
                side="front"
                theme={cardTheme}
                data={data}
                selectedId={null}
                onSelect={() => undefined}
                onBox={() => undefined}
                grid={0}
                snapGuides={false}
                showGrid={false}
                showSafe={false}
                showBleed={false}
                flaggedIds={new Set()}
                backgroundUrl={null}
                logoUrl={logoUrl}
                logoDarkUrl={logoDarkUrl}
                readOnly
              />
            </div>
            <p className="mt-3 text-sm text-muted">Sample data. Background pictures are shown once you start a draft.</p>
            <div className="mt-3 flex flex-wrap gap-3">
              {slot.effective.design && (
                <Btn kind="primary" disabled={busy} onClick={() => void createDraft({ designId: slot.effective.design!.id })}>
                  Edit this design
                </Btn>
              )}
              {slot.published && (
                <Btn kind="danger" disabled={busy} onClick={() => setDialog('revert')}>
                  Revert to default
                </Btn>
              )}
            </div>
          </Card>
          <LayoutPicker
            kind={kind}
            theme={cardTheme}
            data={data}
            heading="Start from a layout"
            onPick={(id) => void createDraft({ builtIn: id })}
          />
        </>
      )}

      {slot && draftExists && template && sideData && (
        <>
          <Card>
            <div className="flex flex-wrap items-center gap-3">
              <Btn kind="primary" disabled={busy || findings.save.length > 0 || !dirty} onClick={() => void saveDraft()}>
                Save draft
              </Btn>
              <Btn
                disabled={!gate.allowed}
                onClick={() => setDialog('publish')}
              >
                Publish
              </Btn>
              <Btn disabled={busy || !dirty} onClick={() => void loadSlot()}>
                Undo unsaved changes
              </Btn>
              <Btn disabled={busy} onClick={() => setDialog('discard')}>
                Discard draft
              </Btn>
              {slot.published && (
                <Btn kind="danger" disabled={busy} onClick={() => setDialog('revert')}>
                  Revert to default
                </Btn>
              )}
            </div>
            {!gate.allowed && gate.reasons.length > 0 && (
              <p className="mt-3 text-sm text-muted">Publishing is off: {gate.reasons[0]}</p>
            )}
          </Card>

          <ProblemList issues={issues} template={template} onSelect={(id) => {
            const inBack = template.back?.elements.some((e) => e.id === id) && !template.front.elements.some((e) => e.id === id);
            setSide(inBack ? 'back' : 'front');
            setSelectedId(id);
          }} />

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
            <div>
              <Card title="Preview and layout">
                <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-ink">
                  {template.back && (
                    <div role="group" aria-label="Side" className="flex gap-2">
                      {(['front', 'back'] as const).map((s) => (
                        <button
                          key={s}
                          type="button"
                          aria-pressed={side === s}
                          onClick={() => {
                            setSide(s);
                            setSelectedId(null);
                          }}
                          className={`rounded-md border px-3 py-2 font-medium ${side === s ? 'border-ink bg-ink text-panel' : 'border-line-strong bg-panel hover:bg-subtle'}`}
                        >
                          {s === 'front' ? 'Front' : 'Back'}
                        </button>
                      ))}
                    </div>
                  )}
                  <label className="flex items-center gap-2">
                    Grid
                    <select
                      value={String(grid)}
                      onChange={(e) => setGrid(Number(e.target.value))}
                      className="rounded-md border border-line-strong bg-panel px-2 py-1"
                    >
                      <option value="0">Off</option>
                      {GRID_STEPS.map((g) => (
                        <option key={g} value={g}>
                          {g} mm
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={showGrid} onChange={(e) => setShowGrid(e.target.checked)} /> Show grid
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={snapGuides} onChange={(e) => setSnapGuides(e.target.checked)} /> Snap to edges and centres
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={showSafe} onChange={(e) => setShowSafe(e.target.checked)} /> Safe area
                  </label>
                  {template.canvas.startsWith('CR80') && (
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={showBleed} onChange={(e) => setShowBleed(e.target.checked)} /> Bleed
                    </label>
                  )}
                </div>
                <div className="mx-auto" >
                  <DesignCanvas
                    template={template}
                    side={side}
                    theme={cardTheme}
                    data={data}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    onBox={onBox}
                    grid={grid}
                    snapGuides={snapGuides}
                    showGrid={showGrid}
                    showSafe={showSafe}
                    showBleed={showBleed}
                    flaggedIds={flagged}
                    backgroundUrl={backgroundUrl}
                    logoUrl={logoUrl}
                    logoDarkUrl={logoDarkUrl}
                  />
                </div>
                <p className="mt-2 text-sm text-muted">
                  Drag an element to move it and drag a corner to resize. With the keyboard, Tab to an element, then use the arrow
                  keys to move it (one grid step each) and Shift with the arrow keys to resize it. Green dashed line: safe area.
                  Red: bleed, which is trimmed off when printed. Red dashed outline: an element with a problem.
                </p>
              </Card>

              <ElementList
                template={template}
                side={side}
                selectedId={selectedId}
                flagged={flagged}
                onSelect={setSelectedId}
                onToggle={(id, hidden) => edit(patchElement(template, side, id, { hidden }))}
              />

              <Card title={`Colour behind the ${side}`}>
                <ColourField
                  id={`side-colour-${kind}`}
                  label="Background colour"
                  allowRefs
                  value={sideData.backgroundColor}
                  resolve={(c) => (c === 'theme.primary' ? theme.primaryColor : c === 'theme.secondary' ? theme.secondaryColor : c === 'theme.accent' ? theme.accentColor : c === 'theme.text' ? theme.textColor : c === 'theme.background' ? theme.backgroundColor : c)}
                  onChange={(c) => edit(setSideColour(template, side, c))}
                />
              </Card>

              <BackgroundCard
                canvas={template.canvas}
                currentId={sideData.backgroundAssetId}
                assets={assets}
                sideName={side}
                onChoose={(id) => edit(setSideBackground(template, side, id))}
                onUploaded={() => void loadAssets()}
              />

              <LayoutPicker
                kind={kind}
                theme={cardTheme}
                data={data}
                heading="Change starting layout"
                onPick={(id) => setDialog({ layout: id })}
              />
            </div>

            <div className="space-y-6">
              {selected ? (
                <Inspector
                  element={selected}
                  canvas={canvasSize(template)}
                  theme={theme}
                  onPatch={(p) => edit(patchElement(template, side, selected.id, p))}
                  onBox={(b) => onBox(selected.id, b)}
                />
              ) : (
                <section className="rounded-lg border border-line bg-panel p-4 text-sm text-ink">
                  <h3 className="mb-1 text-base font-semibold">Element settings</h3>
                  Select an element on the preview or in the list to change its position, font, size, colour and alignment.
                </section>
              )}
              <ExactPreview kind={kind} credentialTypeId={typeId} template={template} disabled={findings.save.length > 0 || dirty} />
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={dialog === 'publish'}
        title={`Publish this ${words.thing} design?`}
        confirmLabel="Publish"
        busy={busy}
        onConfirm={() => void publish()}
        onCancel={() => setDialog(null)}
      >
        <p>{PUBLISH_CONFIRM_TEXT}</p>
        <p className="mt-2 text-sm text-muted">
          Every card keeps verifying: the QR code and the signed data do not change. The previous design is kept in history.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === 'revert'}
        title="Revert to the default design?"
        confirmLabel="Revert to default"
        danger
        busy={busy}
        onConfirm={() => void revert()}
        onCancel={() => setDialog(null)}
      >
        <p>
          Your published {words.thing} design is archived and the default is used again. Existing active {words.thing}s will be
          re-made with the default design.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === 'discard'}
        title="Discard this draft?"
        confirmLabel="Discard draft"
        danger
        busy={busy}
        onConfirm={() => void discard()}
        onCancel={() => setDialog(null)}
      >
        <p>The draft and every unsaved change are deleted. Your published design is not touched.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={typeof dialog === 'object' && dialog !== null}
        title="Replace the draft with this layout?"
        confirmLabel="Use this layout"
        busy={busy}
        onConfirm={() => typeof dialog === 'object' && dialog && applyLayout(dialog.layout)}
        onCancel={() => setDialog(null)}
      >
        <p>The elements and backgrounds in your draft are replaced by the layout. Your published design is not touched.</p>
      </ConfirmDialog>
    </>
  );
}

function studioErrorCode(err: unknown): string {
  return err instanceof ApiError ? err.code : '';
}

function ElementList(props: {
  template: Template;
  side: SideName;
  selectedId: string | null;
  flagged: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onToggle: (id: string, hidden: boolean) => void;
}) {
  const els = getSide(props.template, props.side)?.elements ?? [];
  return (
    <Card title="Elements">
      <p className="mb-2 text-sm text-muted">Tick an element to show it. The QR code and the "Verify only at" line are always shown.</p>
      <ul className="divide-y divide-line">
        {els.map((e) => {
          const required = e.type === 'qr' || e.type === 'verifyNotice';
          const optional = e.type !== 'rect' && e.type !== 'line';
          return (
            <li key={e.id} className="flex items-center gap-3 py-1">
              {optional ? (
                <input
                  type="checkbox"
                  aria-label={`Show ${elementLabel(e)}`}
                  checked={!e.hidden}
                  disabled={required}
                  onChange={(ev) => props.onToggle(e.id, !ev.target.checked)}
                  className="h-5 w-5"
                />
              ) : (
                <span className="inline-block h-5 w-5" aria-hidden="true" />
              )}
              <button
                type="button"
                onClick={() => props.onSelect(e.id)}
                aria-pressed={props.selectedId === e.id}
                className={`flex-1 rounded px-2 py-2 text-left text-sm ${props.selectedId === e.id ? 'bg-nav-active font-semibold text-ink' : 'text-ink hover:bg-subtle'}`}
              >
                {elementLabel(e)}
                {e.hidden ? ' (hidden)' : ''}
                {props.flagged.has(e.id) && <span className="font-semibold text-bad"> (problem)</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {els.length === 0 && <p className="text-sm">This side has no elements.</p>}
    </Card>
  );
}
