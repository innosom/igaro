'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, describeError, type AuthMe } from '@/lib/api';
import { areaAllowed } from '@/lib/platform';
import {
  APP_VERSION,
  DOCS_HREF,
  READY_LABEL,
  isActive,
  navFor,
  readCollapsed,
  readyState,
  searchHref,
  writeCollapsed,
  type NavItem,
  type ReadyState,
} from '@/lib/shell';
import { ICON_SIZE, Icon, IconButton } from './icons';
import { ThemeSwitch } from './theme';
import { Alert, BrandLogo, btnBase, btnKind, linkClass } from './ui';

const DOT: Record<ReadyState, string> = {
  checking: 'bg-muted',
  running: 'bg-ok',
  problem: 'bg-bad',
};

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** Session gate + desktop-app style chrome. /auth/me refreshes the in-memory CSRF token after a full page load. */
export function DashboardShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [me, setMe] = useState<AuthMe | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [ready, setReady] = useState<ReadyState>('checking');

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch(() => router.replace('/login'));
  }, [router]);

  useEffect(() => setCollapsed(readCollapsed(storage())), []);

  // The status bar reads /api/v1/ready (public, no session needed) and refreshes every minute.
  useEffect(() => {
    let live = true;
    const check = () =>
      api
        .get<unknown>('/ready')
        .then((b) => live && setReady(readyState(b)))
        .catch(() => live && setReady(readyState(null)));
    void check();
    const t = setInterval(check, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  // A platform admin landing on the institution overview goes straight to their own home.
  useEffect(() => {
    if (me?.user.role === 'PLATFORM_ADMIN' && path === '/dashboard') router.replace('/dashboard/platform');
  }, [me, path, router]);

  useEffect(() => setDrawer(false), [path]);

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsed(storage(), next);
  }

  if (!me) return <p className="p-6 text-sm">Loading...</p>;

  const isPlatform = me.user.role === 'PLATFORM_ADMIN';
  const groups = navFor(me.user.role);
  const all = [...groups.main, ...groups.settings];
  const allowed = areaAllowed(me.user.role, path);
  const chip = isPlatform ? 'Platform admin' : (me.institution?.name ?? '');

  const link = (n: NavItem) => {
    const current = isActive(n, path, all);
    return (
      <li key={n.href}>
        <Link
          href={n.href}
          aria-current={current ? 'page' : undefined}
          title={collapsed ? n.label : undefined}
          className={`flex items-center gap-3 rounded-md px-3 py-2.5 text-sm text-ink hover:bg-subtle ${
            current ? 'bg-nav-active font-semibold' : 'font-medium'
          }`}
        >
          <Icon name={n.icon} size={ICON_SIZE.row} />
          <span className={collapsed ? 'md:sr-only' : ''}>{n.label}</span>
        </Link>
      </li>
    );
  };

  return (
    <div className="flex h-dvh flex-col bg-page text-ink">
      <header className="topbar flex h-16 shrink-0 items-center gap-2 bg-igaro-amber px-3 text-igaro-ink md:gap-4 md:px-4">
        <IconButton
          icon="menu"
          label="Menu"
          onClick={() => setDrawer((d) => !d)}
          aria-expanded={drawer}
          aria-controls="sidebar"
          className="md:hidden"
        />
        <Link href={isPlatform ? '/dashboard/platform' : '/dashboard'} className="flex items-center gap-2 rounded-md">
          {/* On-amber lockup on the amber bar; the symbol alone in small spaces (phones). */}
          <BrandLogo variant="on-amber" className="hidden h-8 w-auto sm:block" />
          <BrandLogo variant="symbol-on-amber" className="h-8 w-8 sm:hidden" />
        </Link>
        <span className="hidden max-w-48 truncate rounded-full bg-igaro-ink px-3 py-1 text-xs font-semibold text-igaro-paper sm:inline-block">
          {chip}
        </span>
        {!isPlatform ? <SearchBox onGo={(href) => router.push(href)} /> : <div className="flex-1" />}
        <a
          href={DOCS_HREF}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 rounded-md p-2 text-sm font-semibold hover:bg-black/10"
        >
          <Icon name="help" size={ICON_SIZE.bar} />
          <span className="sr-only md:not-sr-only">Help</span>
          <span className="sr-only">(opens in a new tab)</span>
        </a>
        <ThemeSwitch />
        <AccountMenu
          email={me.user.email}
          onDone={() => router.replace('/login')}
        />
      </header>

      <div className="relative flex min-h-0 flex-1">
        {drawer && (
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => setDrawer(false)}
            className="fixed inset-x-0 bottom-8 top-16 z-20 bg-black/40 md:hidden"
          />
        )}
        <aside
          id="sidebar"
          className={`fixed bottom-8 left-0 top-16 z-30 flex w-72 flex-col overflow-y-auto border-r border-line bg-panel p-3 transition-transform md:static md:z-auto md:translate-x-0 md:transition-none ${
            drawer ? 'translate-x-0' : '-translate-x-full'
          } ${collapsed ? 'md:w-[72px]' : 'md:w-[280px]'} md:shrink-0`}
        >
          <nav aria-label="Dashboard" className="flex-1">
            <ul className="space-y-1">{groups.main.map(link)}</ul>
            {groups.settings.length > 0 && (
              <>
                <hr className="my-3 border-line" />
                <ul aria-label="Settings" className="space-y-1">
                  {groups.settings.map(link)}
                </ul>
              </>
            )}
          </nav>
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-pressed={collapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="mt-3 hidden items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium text-ink hover:bg-subtle md:flex"
          >
            <Icon name="collapse" size={ICON_SIZE.row} className={collapsed ? 'rotate-180' : ''} />
            <span className={collapsed ? 'sr-only' : ''}>{collapsed ? 'Expand sidebar' : 'Collapse sidebar'}</span>
          </button>
        </aside>

        {/* `relative` makes the scrolling area the containing block for absolutely positioned children (e.g. the
            visually hidden file inputs in the branding studio). Without it they were placed relative to the outer
            frame, which then grew taller than the window and left an empty band below the status bar. */}
        <main className="relative min-w-0 flex-1 overflow-y-auto p-4 md:p-6">
          {!isPlatform && me.institution?.status === 'SUSPENDED' && (
            <Alert kind="error">This institution is suspended. Issuing is disabled.</Alert>
          )}
          {allowed ? (
            children
          ) : (
            <Alert kind="info">
              {isPlatform ? 'This screen is for institution admins. ' : 'This screen is for platform admins. '}
              <Link href={isPlatform ? '/dashboard/platform' : '/dashboard'} className={linkClass}>
                {isPlatform ? 'Go to institutions' : 'Go to the overview'}
              </Link>
            </Alert>
          )}
        </main>
      </div>

      <footer className="flex h-8 shrink-0 items-center gap-3 border-t border-line bg-panel px-3 text-xs text-ink">
        <span role="status" className="flex items-center gap-1.5">
          <Icon name="status" size={16} className="text-muted" />
          <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${DOT[ready]}`} />
          {READY_LABEL[ready]}
        </span>
        <span className="min-w-0 flex-1 truncate text-center">{chip}</span>
        <span>v{APP_VERSION}</span>
      </footer>
    </div>
  );
}

function SearchBox({ onGo }: { onGo: (href: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        onGo(searchHref(text));
      }}
      className="mx-auto flex min-w-0 max-w-xl flex-1 items-center"
    >
      <label htmlFor="shell-search" className="sr-only">
        Search credentials by number or holder name
      </label>
      <div className="relative w-full">
        <Icon name="search" size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
        <input
          id="shell-search"
          type="search"
          value={text}
          maxLength={100}
          onChange={(e) => setText(e.target.value)}
          placeholder="Search credentials"
          className="w-full rounded-md border border-line-strong bg-panel py-2 pl-9 pr-3 text-sm text-ink"
        />
      </div>
    </form>
  );
}

function AccountMenu({ email, onDone }: { email: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function signOut() {
    await api.logout().catch(() => undefined);
    onDone();
  }

  async function everywhere(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.logoutEverywhere(password);
      onDone();
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    } finally {
      setPassword('');
    }
  }

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="true"
        className="flex items-center gap-1 rounded-md p-2 text-sm font-semibold hover:bg-black/10"
      >
        <Icon name="user" size={ICON_SIZE.bar} />
        <span className="sr-only">Account menu</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-1 w-72 rounded-md border border-line bg-panel p-3 text-sm text-ink shadow-lg">
          <p className="mb-1 text-xs text-muted">Signed in as</p>
          <p className="mb-3 break-all font-semibold">{email}</p>
          <button type="button" onClick={signOut} className="mb-2 w-full rounded-md border border-line-strong px-3 py-2 text-left font-semibold">
            Sign out
          </button>
          {!askPassword ? (
            <button
              type="button"
              onClick={() => setAskPassword(true)}
              className="w-full rounded-md border border-line-strong px-3 py-2 text-left font-semibold"
            >
              Sign out everywhere
            </button>
          ) : (
            <form onSubmit={everywhere}>
              <p className="mb-2 text-xs text-muted">Enter your password to end all your sessions on every device.</p>
              {error && <Alert kind="error">{error}</Alert>}
              <label htmlFor="revoke-password" className="mb-1 block font-medium">
                Password
              </label>
              <input
                id="revoke-password"
                type="password"
                autoComplete="current-password"
                required
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mb-2 block w-full rounded-md border border-line-strong px-3 py-2"
              />
              <button
                type="submit"
                disabled={busy || !password}
                className={`w-full ${btnBase} ${btnKind.danger}`}
              >
                {busy ? 'Please wait...' : 'Sign out everywhere'}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
