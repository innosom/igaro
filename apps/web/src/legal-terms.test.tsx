// T-106 (1)-(3): /privacy and /terms, their links on every public surface, and the accept-terms screen (ADR 0070).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AcceptTerms } from '@/components/accept-terms';
import { LegalLinks } from '@/components/legal-links';
import { LegalPage } from '@/components/legal-page';
import { Markdown } from '@/components/markdown';
import { ThemeProvider } from '@/components/theme';
import { AuthShell, VerifiedByIgaro } from '@/components/ui';
import { createApiClient } from '@/lib/api';
import { LEGAL_FALLBACK, loadLegal } from '@/lib/legal';
import { parseMarkdown, safeHref } from '@/lib/markdown';
import { needsTerms } from '@/lib/terms';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const web = join(__dirname, '..');
const text = (p: string) => readFileSync(join(web, p), 'utf8');

describe('legal pages', () => {
  it('commit only the short placeholder text, which the owner replaces', () => {
    for (const f of ['privacy', 'terms']) {
      const md = text(`content/legal/${f}.md`);
      expect(md).toContain('The final text will be published here before launch.');
      expect(md.split('\n').filter(Boolean).length).toBeLessThanOrEqual(3);
    }
  });

  it('render the Markdown with the iGARO header and footer, and work at 375 px in both themes', async () => {
    for (const [doc, title] of [
      ['privacy', 'Privacy Policy'],
      ['terms', 'Terms of Service'],
    ] as const) {
      const source = await loadLegal(doc);
      const html = renderToStaticMarkup(
        <ThemeProvider initial="dark">
          <LegalPage source={source} />
        </ThemeProvider>,
      );
      expect(renderToStaticMarkup(<ThemeProvider initial="light"><LegalPage source={source} /></ThemeProvider>)).toContain('data-theme="light"');
      expect(html).toContain(`<h1`);
      expect(html).toContain(title);
      expect(html).toContain(LEGAL_FALLBACK);
      expect(html).toContain('alt="iGARO"');
      expect(html).toContain('href="/privacy"');
      expect(html).toContain('href="/terms"');
      expect(html).toContain('max-w-2xl');
      expect(html).toContain('px-4');
      expect(html).toContain('min-h-11');
      // themed by tokens, so the Light and Dark palettes both apply
      expect(html).toContain('data-theme="');
      expect(html).toContain('bg-page text-ink');
      expect(html).not.toMatch(/\bw-\[\d+px\]/);
    }
  });

  it('a missing or empty file shows the placeholder instead of failing', async () => {
    expect(await loadLegal('privacy', join(web, 'content', 'nope'))).toContain(LEGAL_FALLBACK);
  });

  it('pages exist for both routes and are never indexed', () => {
    expect(text('src/app/privacy/page.tsx')).toContain("loadLegal('privacy')");
    expect(text('src/app/terms/page.tsx')).toContain("loadLegal('terms')");
    expect(text('src/app/layout.tsx')).toContain('robots: { index: false');
  });
});

describe('markdown renderer is safe', () => {
  it('shows raw HTML as text, never as markup', () => {
    const html = renderToStaticMarkup(<Markdown source={'# T\n\n<script>alert(1)</script> and <img src=x onerror=alert(1)>'} />);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });
  it('only allows http, https, mailto and same-site links', () => {
    expect(safeHref('https://igaro.example/x')).toBe('https://igaro.example/x');
    expect(safeHref('mailto:privacy@igaro.example')).toBe('mailto:privacy@igaro.example');
    expect(safeHref('/terms')).toBe('/terms');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', '/\\evil.example', 'vbscript:x', ' javascript:x']) {
      expect(safeHref(bad), bad).toBeNull();
    }
    const html = renderToStaticMarkup(<Markdown source="[click](javascript:alert(1)) [ok](https://a.example)" />);
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="https://a.example"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
  it('renders headings, lists, bold and code', () => {
    const b = parseMarkdown('# A\n\n## B\n\n- one\n- two\n\n1. x\n2. y\n\n**bold** and `code`');
    expect(b.map((x) => x.t)).toEqual(['h', 'h', 'ul', 'ol', 'p']);
    const html = renderToStaticMarkup(<Markdown source="**bold** and `code`" />);
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('code');
  });
});

describe('links in the footers', () => {
  it('LegalLinks has 44 px tall links to /privacy and /terms', () => {
    const html = renderToStaticMarkup(<LegalLinks />);
    expect(html).toMatch(/href="\/privacy"[^>]*min-h-11/);
    expect(html).toMatch(/href="\/terms"[^>]*min-h-11/);
  });
  it('are on the verification page and the holder page (VerifiedByIgaro), and on the login page (AuthShell)', () => {
    expect(renderToStaticMarkup(<VerifiedByIgaro />)).toMatch(/href="\/privacy"[\s\S]*href="\/terms"/);
    expect(text('src/app/v/[token]/page.tsx')).toContain('<VerifiedByIgaro');
    expect(text('src/app/h/[token]/page.tsx')).toContain('<VerifiedByIgaro');
    const login = renderToStaticMarkup(<AuthShell title="Sign in">x</AuthShell>);
    expect(login).toContain('href="/privacy"');
    expect(login).toContain('href="/terms"');
    expect(text('src/app/login/login-form.tsx')).toContain('<AuthShell');
  });
  it('are in the dashboard footer, which keeps working on a phone', () => {
    const shell = text('src/components/dashboard-shell.tsx');
    expect(shell).toMatch(/<footer[\s\S]*<LegalLinks[\s\S]*<\/footer>/);
  });
  it('the public pages keep noindex and the no-referrer policy', () => {
    for (const p of ['src/app/v/[token]/page.tsx', 'src/app/h/[token]/page.tsx']) {
      expect(text(p)).toMatch(/robots: \{ index: false/);
      expect(text(p)).toContain("referrer: 'no-referrer'");
    }
    expect(text('next.config.mjs')).toContain("key: 'Referrer-Policy', value: 'no-referrer'");
  });
});

describe('accept terms screen', () => {
  const html = renderToStaticMarkup(<AcceptTerms version="2026-12-draft" onAccepted={() => undefined} onSignOut={() => undefined} />);

  it('has short text, a link to /terms, a checkbox, "Accept and continue" (disabled until ticked) and sign out', () => {
    expect(html).toContain('Accept the Terms of Service');
    expect(html).toContain('href="/terms"');
    expect(html).toContain('type="checkbox"');
    expect(html).toMatch(/<button type="submit" disabled=""[^>]*>Accept and continue/);
    expect(html).toContain('Sign out');
    expect(html).toContain('2026-12-draft');
  });

  it('works at 375 px: one column, 44 px rows and buttons, no fixed widths', () => {
    expect(html).toContain('max-w-md');
    expect(html).toContain('min-h-11');
    expect(html.match(/min-h-11/g)!.length).toBeGreaterThanOrEqual(4);
    expect(html).toContain('w-full');
    expect(html).not.toMatch(/\bw-\[\d+px\]/);
  });

  it('is shown by the dashboard shell instead of the dashboard when /auth/me says not accepted', () => {
    const shell = text('src/components/dashboard-shell.tsx');
    expect(shell).toContain('needsTerms(me)');
    expect(shell.indexOf('needsTerms(me)')).toBeLessThan(shell.indexOf('<header className="topbar'));
    expect(needsTerms({ terms: { version: 'v', accepted: false } })).toBe(true);
    expect(needsTerms({ terms: { version: 'v', accepted: true } })).toBe(false);
    expect(needsTerms({})).toBe(false); // platform admins have no terms field
    expect(needsTerms(null)).toBe(false);
  });

  it('the client never names a version: it posts an empty body with the CSRF header', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchStub = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { id: 'u', email: 'a@b.c', name: 'A', role: 'INSTITUTION_ADMIN' },
            institution: null,
            terms: { version: '2026-12-draft', accepted: false },
            csrfToken: 'csrf-1',
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 204 });
    });
    const client = createApiClient({ fetch: fetchStub as unknown as typeof fetch });
    const me = await client.me();
    expect(me.terms).toEqual({ version: '2026-12-draft', accepted: false });
    expect(me).not.toHaveProperty('csrfToken');
    await client.acceptTerms();
    const post = calls[1]!;
    expect(post.url).toBe('/api/v1/auth/terms/accept');
    expect(post.init.method).toBe('POST');
    expect(post.init.body).toBe('{}');
    expect((post.init.headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf-1');
  });
});
