'use client';

import { useState, type KeyboardEvent } from 'react';
import { api } from '@/lib/api';
import type { Profile } from '@/lib/dash-types';
import type { ThemeView } from '@/lib/studio';
import { STUDIO_TABS, nextTab, type StudioTab } from '@/lib/studio-tabs';
import { Loading, PageTitle, useLoad } from '@/components/dash';
import { DesignTab } from './design-tab';
import { ThemeTab } from './theme-tab';

const loadTheme = () => api.get<ThemeView>('/institution/theme');
const loadProfile = () => api.get<Profile>('/institution');

/**
 * Branding studio (ADR 0052, T-078): tabs Theme / ID card / Certificate. Panels are mounted the first time they are
 * opened and then kept (hidden), so unsaved edits in one tab survive a look at another.
 */
export function BrandingStudio() {
  const theme = useLoad(loadTheme);
  const profile = useLoad(loadProfile);
  const [tab, setTab] = useState<StudioTab>('theme');
  const [visited, setVisited] = useState<Set<StudioTab>>(new Set(['theme']));
  const [dirty, setDirty] = useState<Record<string, boolean>>({});

  function open(t: StudioTab) {
    setTab(t);
    setVisited((v) => new Set(v).add(t));
  }

  function onKey(e: KeyboardEvent, current: StudioTab) {
    const n = nextTab(current, e.key);
    if (!n) return;
    e.preventDefault();
    open(n);
    document.getElementById(`studio-tab-${n}`)?.focus();
  }

  const ready = theme.data && profile.data;
  return (
    <>
      <PageTitle>Branding</PageTitle>
      <p className="mb-4 max-w-3xl text-sm text-muted">
        Make your cards, certificates, verification page and holder page look like your institution. Nothing here changes what is
        signed: every credential keeps verifying whatever the design.
      </p>
      <Loading error={theme.error ?? profile.error} loading={!ready && (theme.loading || profile.loading)} />
      {ready && (
        <>
          <div role="tablist" aria-label="Branding" className="mb-4 flex flex-wrap gap-1 border-b border-line">
            {STUDIO_TABS.map((t) => (
              <button
                key={t.id}
                id={`studio-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={`studio-panel-${t.id}`}
                tabIndex={tab === t.id ? 0 : -1}
                onClick={() => open(t.id)}
                onKeyDown={(e) => onKey(e, t.id)}
                className={`-mb-px rounded-t-md border border-b-0 px-4 py-3 text-base font-semibold ${
                  tab === t.id ? 'border-line bg-panel text-ink' : 'border-transparent text-muted hover:bg-subtle'
                }`}
              >
                {t.label}
                {dirty[t.id] && <span className="font-normal"> (unsaved)</span>}
              </button>
            ))}
          </div>

          <div id="studio-panel-theme" role="tabpanel" aria-labelledby="studio-tab-theme" hidden={tab !== 'theme'}>
            <ThemeTab theme={theme} profile={profile} />
          </div>
          {(['ID_CARD', 'CERTIFICATE'] as const).map((kind) => {
            const id: StudioTab = kind === 'ID_CARD' ? 'id' : 'certificate';
            return (
              <div key={id} id={`studio-panel-${id}`} role="tabpanel" aria-labelledby={`studio-tab-${id}`} hidden={tab !== id}>
                {visited.has(id) && (
                  <DesignTab
                    kind={kind}
                    theme={theme.data!}
                    institutionName={profile.data!.name}
                    cardTitle={profile.data!.cardTitle}
                    onDirty={(d) => setDirty((s) => (s[id] === d ? s : { ...s, [id]: d }))}
                  />
                )}
              </div>
            );
          })}
        </>
      )}
    </>
  );
}
