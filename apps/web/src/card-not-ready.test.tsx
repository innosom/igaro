// T-144: the holder page offers the card only once the API reports it stored; the shared button is 44 px on phones.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HolderPage from '@/app/h/[token]/page';
import { btnBase } from '@/components/ui';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
afterEach(() => vi.unstubAllGlobals());

const inst = { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };
const page = async (links: Record<string, unknown>) => {
  vi.stubGlobal('fetch', async () =>
    new Response(
      JSON.stringify({
        holder: { fullName: 'Ada Obi' },
        institution: inst,
        credentials: [{ verificationToken: 'Xq3AbCdEfGhIjKlMnOpQrS', status: 'ACTIVE', type: { code: 'ID', name: 'ID', kind: 'ID_CARD' }, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, links }],
      }),
      { status: 200 },
    ),
  );
  return renderToStaticMarkup(await HolderPage({ params: Promise.resolve({ token: 'Hq3AbCdEfGhIjKlMnOpQrS' }) }));
};

describe('card not ready', () => {
  it('says so and shows no card download while the API offers no card link', async () => {
    const html = await page({ card: null, cardPdf: null });
    expect(html).toContain('Your card is not ready yet');
    expect(html).not.toContain('Download card');
  });
  it('shows the downloads once the links exist', async () => {
    const html = await page({ card: '/api/v1/holder/t/card.png', cardPdf: '/api/v1/holder/t/card.pdf' });
    expect(html).not.toContain('not ready yet');
    expect(html).toContain('Download card (PNG image)');
  });
});

describe('shared button at 375 px', () => {
  it('is at least 44 px (min-h-11) below 640 px', () => {
    expect(btnBase).toContain('max-sm:min-h-11');
  });
});
