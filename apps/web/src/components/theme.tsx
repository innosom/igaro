'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import { THEME_LABEL, nextTheme, storeTheme, themeClass, type ThemeMode } from '@/lib/theme';
import { Icon } from './icons';

const Ctx = createContext<{ mode: ThemeMode; set: (m: ThemeMode) => void } | null>(null);

/** Wraps a themed screen. The initial mode comes from the cookie read on the server, so the first paint is right. */
export function ThemeProvider({ initial, children }: { initial: ThemeMode; children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(initial);
  const set = (m: ThemeMode) => {
    setMode(m);
    storeTheme(document, m);
  };
  return (
    <Ctx.Provider value={{ mode, set }}>
      <div id="theme-root" data-theme={mode} className={`min-h-screen bg-page text-ink ${themeClass(mode)}`}>
        {children}
      </div>
    </Ctx.Provider>
  );
}

/** Sun / moon / monitor icon button that cycles Light, Dark, System. */
export function ThemeSwitch({ className = '' }: { className?: string }) {
  const ctx = useContext(Ctx);
  if (!ctx) return null;
  const { mode, set } = ctx;
  const next = nextTheme(mode);
  const icon = mode === 'light' ? 'sun' : mode === 'dark' ? 'moon' : 'monitor';
  return (
    <button
      type="button"
      onClick={() => set(next)}
      aria-label={`Theme: ${THEME_LABEL[mode]}. Switch to ${THEME_LABEL[next]}`}
      title={`Theme: ${THEME_LABEL[mode]} (click for ${THEME_LABEL[next]})`}
      className={`flex items-center gap-1 rounded-md p-2 text-sm font-semibold hover:bg-black/10 ${className}`}
    >
      <Icon name={icon} size={22} />
      <span className="sr-only md:not-sr-only">{THEME_LABEL[mode]}</span>
    </button>
  );
}
