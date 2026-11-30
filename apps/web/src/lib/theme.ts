/** Light / Dark / System preference for the dashboard, platform admin and login (T-073). */
export type ThemeMode = 'light' | 'dark' | 'system';

export const THEME_COOKIE = 'igaro-theme';
export const THEME_MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];
const ONE_YEAR = 60 * 60 * 24 * 365;

/** Anything that is not a known mode (missing, tampered) is System. */
export function parseTheme(value: string | undefined | null): ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

/** The switch cycles Light -> Dark -> System -> Light. */
export function nextTheme(mode: ThemeMode): ThemeMode {
  return mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
}

/** Class for the theme wrapper. `dark` is explicit; `theme-system` follows prefers-color-scheme in CSS. */
export function themeClass(mode: ThemeMode): string {
  return mode === 'dark' ? 'dark' : mode === 'system' ? 'theme-system' : '';
}

/** The cookie holds a UI preference only (no token, no identity), so it is readable by script and not httpOnly. */
export function themeCookie(mode: ThemeMode, secure = false): string {
  return `${THEME_COOKIE}=${mode}; Path=/; Max-Age=${ONE_YEAR}; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export const THEME_LABEL: Record<ThemeMode, string> = { light: 'Light', dark: 'Dark', system: 'System' };

/** Stores the choice; `doc` is `document` in the browser. */
export function storeTheme(doc: { cookie: string; location?: { protocol: string } }, mode: ThemeMode): void {
  doc.cookie = themeCookie(mode, doc.location?.protocol === 'https:');
}
