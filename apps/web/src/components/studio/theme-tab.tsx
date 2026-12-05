'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { onColour } from '@igaro/card-design/browser';
import { api, describeError } from '@/lib/api';
import { diffPatch, emptyToNull, PUBLIC_FIELD_OPTIONS, togglePublicField } from '@/lib/dashboard';
import type { Profile } from '@/lib/dash-types';
import {
  ACCEPTED_LOGO_TYPES,
  FONT_OPTIONS,
  LOGO_ACCEPT,
  THEME_FIELDS,
  checkUploadFile,
  fontStack,
  hasBlockingThemeProblem,
  isKnownFont,
  rejectionText,
  suggestColours,
  themeProblems,
  type AssetPurpose,
  type ThemeField,
  type ThemeView,
} from '@/lib/studio';
import { assetImageUrl, studioErrorText, uploadAsset, waitForAsset } from '@/lib/studio-api';
import { Btn, Card, Loading } from '@/components/dash';
import { Alert, Field } from '@/components/ui';
import { ColourField } from './colour-field';
import { DropZone } from './drop-zone';

/** What `useLoad` returns; the studio shell loads the theme and profile once and shares them with every tab. */
export interface Loaded<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

type Draft = Record<
  'primaryColor' | 'secondaryColor' | 'accentColor' | 'textColor' | 'backgroundColor' | 'headingFont' | 'bodyFont',
  string
>;

const toDraft = (t: ThemeView): Draft => ({
  primaryColor: t.primaryColor,
  secondaryColor: t.secondaryColor,
  accentColor: t.accentColor,
  textColor: t.textColor,
  backgroundColor: t.backgroundColor,
  headingFont: t.headingFont,
  bodyFont: t.bodyFont,
});

export function ThemeTab({ theme, profile }: { theme: Loaded<ThemeView>; profile: Loaded<Profile> }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  useEffect(() => {
    if (theme.data) setDraft(toDraft(theme.data));
  }, [theme.data]);

  const problems = draft ? themeProblems(draft) : [];
  const problemFor = (f: ThemeField) => problems.find((p) => p.field === f) ?? null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!theme.data || !draft) return;
    const patch = diffPatch(toDraft(theme.data) as unknown as Record<string, unknown>, draft as unknown as Record<string, unknown>);
    if (Object.keys(patch).length === 0) {
      setNotice('Nothing to save.');
      return;
    }
    if (hasBlockingThemeProblem(draft)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.patch<ThemeView>('/institution/theme', patch);
      setWarnings((saved.warnings ?? []).map((w) => `${w.fields.join(' and ')}: contrast ${w.ratio.toFixed(2)}:1 is under 3:1.`));
      setNotice('Theme saved. Your active cards and certificates are being re-made with it.');
      theme.reload();
    } catch (err) {
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Loading error={theme.error ?? profile.error} loading={theme.loading || profile.loading} />
      {notice && <Alert kind="success">{notice}</Alert>}
      {error && <Alert kind="error">{error}</Alert>}
      {draft && theme.data && (
        <>
          <form onSubmit={save} noValidate>
            <div className="grid gap-6 lg:grid-cols-2">
              <Card title="Colours">
                <p className="mb-3 text-sm text-muted">
                  These colours are used on your cards, certificates, the header of your verification page and the page your
                  holders open. The iGARO dashboard keeps its own look.
                </p>
                {THEME_FIELDS.map((f) => (
                  <ColourField
                    key={f.key}
                    id={`theme-${f.key}`}
                    label={f.label}
                    hint={f.hint}
                    value={draft[f.key]}
                    onChange={(v) => setDraft({ ...draft, [f.key]: v })}
                    problem={problemFor(f.key)}
                  />
                ))}
                {warnings.length > 0 && (
                  <Alert kind="info">
                    <ul className="list-disc pl-5">
                      {warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  </Alert>
                )}
              </Card>
              <div>
                <Card title="Preview">
                  <ThemePreview draft={draft} />
                </Card>
                <Card title="Fonts">
                  <FontSelect
                    id="headingFont"
                    label="Heading font"
                    value={draft.headingFont}
                    onChange={(v) => setDraft({ ...draft, headingFont: v })}
                  />
                  <FontSelect id="bodyFont" label="Body font" value={draft.bodyFont} onChange={(v) => setDraft({ ...draft, bodyFont: v })} />
                  <p className="text-sm text-muted">
                    Fonts are built into iGARO, so nothing is loaded from other websites. If a name uses letters a font does not
                    have, a font that does (Noto Sans or Amiri) is used for those letters.
                  </p>
                </Card>
              </div>
            </div>
            <div className="mb-6">
              <Btn type="submit" kind="primary" disabled={busy || hasBlockingThemeProblem(draft)}>
                Save theme
              </Btn>
              {hasBlockingThemeProblem(draft) && (
                <p role="alert" className="mt-2 text-sm font-medium text-bad">
                  <span aria-hidden="true">! </span>Fix the text and background contrast to save.
                </p>
              )}
            </div>
          </form>

          <LogoCard
            theme={theme.data}
            onChanged={theme.reload}
            onUseColour={(field, hex) => setDraft({ ...draft, [field]: hex })}
            setError={setError}
            setNotice={setNotice}
          />
          {profile.data && <ProfileCard profile={profile.data} onSaved={profile.reload} />}
        </>
      )}
    </>
  );
}

function FontSelect(props: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  const note = FONT_OPTIONS.find((f) => f.id === props.value)?.note ?? '';
  return (
    <div className="mb-4">
      <label htmlFor={props.id} className="mb-1 block text-sm font-medium text-ink">
        {props.label}
      </label>
      <select
        id={props.id}
        value={props.value}
        onChange={(e) => isKnownFont(e.target.value) && props.onChange(e.target.value)}
        className="block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink max-sm:min-h-11"
      >
        {FONT_OPTIONS.map((f) => (
          <option key={f.id} value={f.id}>
            {f.label} - {f.note}
          </option>
        ))}
      </select>
      {/* SVG text so the sample is drawn in the chosen font without an inline style (strict CSP). */}
      <svg role="img" aria-label={`${props.label} sample: ${note}`} viewBox="0 0 320 34" className="mt-2 block h-9 w-full max-w-sm">
        <text x="0" y="24" fontSize="22" fontFamily={fontStack(props.value)} fontWeight={props.id === 'headingFont' ? 700 : 400} fill="currentColor" className="text-ink">
          Alex Sample 0123 Aa
        </text>
      </svg>
    </div>
  );
}

function ThemePreview({ draft }: { draft: Draft }) {
  const hex = (v: string) => (/^#[0-9a-f]{6}$/.test(v) ? v : '#cccccc');
  const p = hex(draft.primaryColor);
  const s = hex(draft.secondaryColor);
  const a = hex(draft.accentColor);
  const t = hex(draft.textColor);
  const b = hex(draft.backgroundColor);
  return (
    <svg role="img" aria-label="Preview of the colours and fonts on a verification page header and body text" viewBox="0 0 360 200" className="block h-auto w-full rounded-md border border-line-strong">
      <rect width="360" height="200" fill={b} />
      <rect width="360" height="44" fill={p} />
      <rect y="44" width="360" height="4" fill={a} />
      <text x="16" y="29" fontSize="17" fontWeight="700" fontFamily={fontStack(draft.headingFont)} fill={onColour(p)}>
        Your institution
      </text>
      <text x="16" y="82" fontSize="18" fontWeight="700" fontFamily={fontStack(draft.headingFont)} fill={t}>
        Alex Sample
      </text>
      <text x="16" y="106" fontSize="13" fontFamily={fontStack(draft.bodyFont)} fill={t}>
        Student ID. Issued 15 January 2026.
      </text>
      <text x="16" y="126" fontSize="13" fontFamily={fontStack(draft.bodyFont)} fill={t}>
        Body text uses the text colour on the background.
      </text>
      <rect x="16" y="144" width="150" height="38" rx="6" fill={s} />
      <text x="91" y="168" fontSize="13" fontWeight="700" textAnchor="middle" fontFamily={fontStack(draft.bodyFont)} fill={onColour(s)}>
        Secondary
      </text>
      <rect x="182" y="144" width="150" height="38" rx="6" fill="none" stroke={a} strokeWidth="3" />
      <text x="257" y="168" fontSize="13" fontWeight="700" textAnchor="middle" fontFamily={fontStack(draft.bodyFont)} fill={t}>
        Accent
      </text>
    </svg>
  );
}

function LogoCard(props: {
  theme: ThemeView;
  onChanged: () => void;
  onUseColour: (field: 'primaryColor' | 'secondaryColor' | 'accentColor', hex: string) => void;
  setError: (m: string | null) => void;
  setNotice: (m: string | null) => void;
}) {
  const { theme } = props;
  const [busy, setBusy] = useState<AssetPurpose | null>(null);
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  const [suggestError, setSuggestError] = useState<string | null>(null);

  async function upload(file: File, purpose: 'LOGO' | 'LOGO_DARK') {
    const early = checkUploadFile(file, purpose);
    props.setNotice(null);
    if (early) {
      props.setError(early);
      return;
    }
    setBusy(purpose);
    props.setError(null);
    try {
      const a = await uploadAsset(file, purpose, null);
      const done = await waitForAsset(a.id);
      if (done.status !== 'READY') {
        props.setError(rejectionText(done.rejectionCode));
        return;
      }
      await api.patch<ThemeView>('/institution/theme', purpose === 'LOGO' ? { logoAssetId: done.id } : { logoDarkAssetId: done.id });
      props.setNotice(purpose === 'LOGO' ? 'Logo saved.' : 'Dark-background logo saved.');
      setSuggestions(null);
      props.onChanged();
    } catch (err) {
      props.setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(null);
    }
  }

  async function clear(purpose: 'LOGO' | 'LOGO_DARK') {
    setBusy(purpose);
    props.setError(null);
    try {
      await api.patch<ThemeView>('/institution/theme', purpose === 'LOGO' ? { logoAssetId: null } : { logoDarkAssetId: null });
      props.setNotice('Logo removed.');
      props.onChanged();
    } catch (err) {
      props.setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(null);
    }
  }

  const suggest = useCallback(async () => {
    if (!theme.logoAssetId) return;
    setSuggestError(null);
    try {
      setSuggestions(await coloursOfImage(assetImageUrl(theme.logoAssetId)));
    } catch {
      setSuggestError('The colours of the logo could not be read. Pick the colours by hand.');
    }
  }, [theme.logoAssetId]);

  return (
    <Card title="Logo">
      <div className="grid gap-6 md:grid-cols-2">
        <div>
          <h3 className="mb-2 text-base font-semibold text-ink">Logo</h3>
          {theme.logoAssetId ? (
            <div className="mb-3 inline-block rounded-md border border-line bg-white p-2">
              <img src={assetImageUrl(theme.logoAssetId)} alt="Your logo" className="h-20 w-auto max-w-full object-contain" />
            </div>
          ) : (
            <p className="mb-3 text-sm">{theme.hasLogo ? 'A logo is set (uploaded before the studio).' : 'No logo yet.'}</p>
          )}
          <DropZone label="Upload logo" accept={LOGO_ACCEPT} types={ACCEPTED_LOGO_TYPES} busy={busy === 'LOGO'} disabled={busy !== null} onFile={(f) => void upload(f, 'LOGO')} />
          {theme.hasLogo && (
            <Btn onClick={() => void clear('LOGO')} disabled={busy !== null}>
              Remove logo
            </Btn>
          )}
        </div>
        <div>
          <h3 className="mb-2 text-base font-semibold text-ink">Logo for dark backgrounds (optional)</h3>
          {theme.logoDarkAssetId ? (
            <div className="mb-3 inline-block rounded-md border border-line bg-neutral-800 p-2">
              <img src={assetImageUrl(theme.logoDarkAssetId)} alt="Your logo for dark backgrounds" className="h-20 w-auto max-w-full object-contain" />
            </div>
          ) : (
            <p className="mb-3 text-sm">{theme.hasLogoDark ? 'A dark-background logo is set.' : 'None. The normal logo is used everywhere.'}</p>
          )}
          <DropZone
            label="Upload light-on-dark logo"
            accept={LOGO_ACCEPT}
            types={ACCEPTED_LOGO_TYPES}
            busy={busy === 'LOGO_DARK'}
            disabled={busy !== null}
            onFile={(f) => void upload(f, 'LOGO_DARK')}
          />
          {theme.hasLogoDark && (
            <Btn onClick={() => void clear('LOGO_DARK')} disabled={busy !== null}>
              Remove dark-background logo
            </Btn>
          )}
        </div>
      </div>
      {theme.logoAssetId && (
        <div className="mt-4 border-t border-line pt-4">
          <Btn onClick={() => void suggest()}>Use colours from my logo</Btn>
          {suggestError && (
            <p role="alert" className="mt-2 text-sm font-medium text-bad">
              <span aria-hidden="true">! </span>
              {suggestError}
            </p>
          )}
          {suggestions && suggestions.length === 0 && <p className="mt-2 text-sm">No clear colours were found in the logo.</p>}
          {suggestions && suggestions.length > 0 && (
            <ul className="mt-3 space-y-2" aria-label="Colours found in your logo">
              {suggestions.map((c) => (
                <li key={c} className="flex flex-wrap items-center gap-2 text-sm">
                  <svg width="28" height="28" viewBox="0 0 28 28" role="img" aria-label={`Swatch ${c}`}>
                    <rect width="28" height="28" rx="4" fill={c} stroke="#767676" />
                  </svg>
                  <span className="w-20 font-mono">{c}</span>
                  <Btn onClick={() => props.onUseColour('primaryColor', c)}>Use as primary</Btn>
                  <Btn onClick={() => props.onUseColour('secondaryColor', c)}>Use as secondary</Btn>
                  <Btn onClick={() => props.onUseColour('accentColor', c)}>Use as accent</Btn>
                </li>
              ))}
              <li className="text-sm text-muted">The colours are filled in above. Check the contrast notes, then press Save theme.</li>
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

/** Reads a same-origin image into a small canvas and returns its dominant colours. */
async function coloursOfImage(url: string): Promise<string[]> {
  const img = new Image();
  img.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('load'));
    img.src = url;
  });
  const scale = Math.min(1, 96 / Math.max(img.naturalWidth, img.naturalHeight, 1));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('canvas');
  ctx.drawImage(img, 0, 0, w, h);
  return suggestColours(ctx.getImageData(0, 0, w, h).data, 5);
}

function ProfileCard({ profile, onSaved }: { profile: Profile; onSaved: () => void }) {
  const [cardTitle, setCardTitle] = useState(profile.cardTitle ?? '');
  const [fields, setFields] = useState<string[]>(profile.publicFields);
  const [titleError, setTitleError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (cardTitle.trim().length > 100) {
      setTitleError('Card title must be 100 characters or fewer.');
      return;
    }
    setTitleError(undefined);
    const patch = diffPatch(
      { cardTitle: profile.cardTitle, publicFields: profile.publicFields },
      { cardTitle: emptyToNull(cardTitle), publicFields: fields },
    );
    if (Object.keys(patch).length === 0) {
      setNotice('Nothing to save.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.patch<Profile>('/institution', patch);
      setNotice('Saved.');
      onSaved();
    } catch (err) {
      setError(studioErrorText(err) ?? describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Card title and public fields">
      <form onSubmit={save} noValidate>
        {notice && <Alert kind="success">{notice}</Alert>}
        {error && <Alert kind="error">{error}</Alert>}
        <Field id="cardTitle" label="Card title" value={cardTitle} onChange={setCardTitle} error={titleError} hint="Shown on the card and the verification page header." />
        <fieldset className="mb-4">
          <legend className="mb-1 text-sm font-medium">Fields shown on the public verification page</legend>
          <label className="flex items-center gap-2 py-1 text-sm max-sm:min-h-11">
            <input type="checkbox" checked disabled /> Name (always shown)
          </label>
          <label className="flex items-center gap-2 py-1 text-sm max-sm:min-h-11">
            <input type="checkbox" checked disabled /> Status (always shown)
          </label>
          {PUBLIC_FIELD_OPTIONS.map((o) => (
            <label key={o.key} className="flex items-center gap-2 py-1 text-sm max-sm:min-h-11">
              <input type="checkbox" checked={fields.includes(o.key)} onChange={(e) => setFields((f) => togglePublicField(f, o.key, e.target.checked))} />
              {o.label}
            </label>
          ))}
        </fieldset>
        <Btn type="submit" kind="primary" disabled={busy}>
          Save
        </Btn>
      </form>
    </Card>
  );
}
