// Pure helpers for the dashboard shell (no React, no network).

export type IconName =
  | 'overview'
  | 'credentials'
  | 'issue'
  | 'holders'
  | 'import'
  | 'types'
  | 'audit'
  | 'branding'
  | 'keys'
  | 'institutions';

export interface NavItem {
  href: string;
  label: string;
  icon: IconName;
}

export const MAIN_NAV: NavItem[] = [
  { href: '/dashboard', label: 'Overview', icon: 'overview' },
  { href: '/dashboard/credentials', label: 'Credentials', icon: 'credentials' },
  { href: '/dashboard/credentials/new', label: 'Issue', icon: 'issue' },
  { href: '/dashboard/holders', label: 'Holders', icon: 'holders' },
  { href: '/dashboard/import', label: 'Import', icon: 'import' },
  { href: '/dashboard/types', label: 'Credential types', icon: 'types' },
  { href: '/dashboard/audit', label: 'Audit log', icon: 'audit' },
];

export const SETTINGS_NAV: NavItem[] = [
  { href: '/dashboard/branding', label: 'Branding', icon: 'branding' },
  { href: '/dashboard/keys', label: 'Signing keys', icon: 'keys' },
];

export const PLATFORM_NAV: NavItem[] = [{ href: '/dashboard/platform', label: 'Institutions', icon: 'institutions' }];

export interface NavGroups {
  main: NavItem[];
  settings: NavItem[];
}

export function navFor(role: 'PLATFORM_ADMIN' | 'INSTITUTION_ADMIN'): NavGroups {
  return role === 'PLATFORM_ADMIN'
    ? { main: PLATFORM_NAV, settings: [] }
    : { main: MAIN_NAV, settings: SETTINGS_NAV };
}

/**
 * Whether `item` is the current page. The longest matching href wins, so /dashboard/credentials/new
 * highlights Issue only, and /dashboard/credentials/<id> highlights Credentials.
 */
export function isActive(item: NavItem, path: string, all: NavItem[]): boolean {
  const matches = (href: string) => (href === '/dashboard' ? path === href : path === href || path.startsWith(`${href}/`));
  if (!matches(item.href)) return false;
  return !all.some((o) => o.href.length > item.href.length && matches(o.href));
}

export const COLLAPSE_KEY = 'igaro.sidebar.collapsed';

export function readCollapsed(storage: Pick<Storage, 'getItem'> | undefined): boolean {
  try {
    return storage?.getItem(COLLAPSE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeCollapsed(storage: Pick<Storage, 'setItem'> | undefined, collapsed: boolean): void {
  try {
    storage?.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
  } catch {
    // Storage may be blocked (private mode); the preference is just not remembered.
  }
}

export type ReadyState = 'checking' | 'running' | 'problem';

export const READY_LABEL: Record<ReadyState, string> = {
  checking: 'Checking...',
  running: 'System running',
  problem: 'Service problem',
};

/** Maps the outcome of GET /ready: `undefined` = still loading, `null` = request failed (503 or network). */
export function readyState(body: unknown | null | undefined): ReadyState {
  if (body === undefined) return 'checking';
  return (body as { status?: unknown } | null)?.status === 'ready' ? 'running' : 'problem';
}

/** Where the top-bar search goes: the existing credential list filter. Empty text opens the unfiltered list. */
export function searchHref(text: string): string {
  const t = text.trim().slice(0, 100);
  return t ? `/dashboard/credentials?q=${encodeURIComponent(t)}` : '/dashboard/credentials';
}

export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '0.0.0';

/** Project documentation (opens in a new tab; a navigation, not a runtime request). */
export const DOCS_HREF = 'https://github.com/innosom/igaro/tree/main/docs';
