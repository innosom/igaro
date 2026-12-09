// iGARO platform admin E2E (T-101, covers T-099/T-100): stats, search, detail, resend invite, suspend by slug -> "valid, with warning",
// and the platform pages at 375 px. Read tools/e2e/README.md for the environment (own database, ADR 0068).
//
// Self-contained and independent of demo.spec.ts: it creates two institutions with unique names per run.
//   A "E2E Platform A <run>": its first admin never accepts until the resend step, so the invite is PENDING (resend needs that).
//   B "E2E Platform B <run>": its admin accepts, issues one credential, and B is then suspended and reactivated.
// Nothing is deleted (institutions cannot be). Tokens are never printed; mail bodies are only parsed in memory.
import { randomBytes } from 'node:crypto';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { png } from './fixtures.js';
import { firstMessageText, messageText, search, waitForMessages } from './mailpit.js';

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required (see tools/e2e/README.md)`);
  return v;
};

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000';
const run = randomBytes(4).toString('hex');
const s = {
  a: { name: `E2E Platform A ${run}`, slug: `e2e-pa-${run}`, email: `admin-a-${run}@e2e.test`, id: '', password: `E2e-${randomBytes(12).toString('base64url')}` },
  b: { name: `E2E Platform B ${run}`, slug: `e2e-pb-${run}`, email: `admin-b-${run}@e2e.test`, id: '', password: `E2e-${randomBytes(12).toString('base64url')}` },
  holderName: `Plat Holder ${run}`,
  holderExt: `plat-${run}`,
  typeCode: `PLAT_${run.toUpperCase()}`,
  typeName: `Platform Type ${run}`,
  token: '', // verification token of B's credential
  oldInviteIds: [] as string[],
  oldInviteToken: '',
};

const heading = (page: Page, text: string) => page.getByRole('heading', { name: text, exact: true });
const lastSegment = (url: string): string => new URL(url, baseURL).pathname.split('/').filter(Boolean).pop()!;
const inviteToken = (text: string): string => {
  const m = /\/invite\/accept#token=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error('the invite email carries no accept link');
  return m[1]!;
};

async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

async function acceptInvite(page: Page, token: string, password: string): Promise<void> {
  await page.goto('about:blank'); // a hash-only change would not reload the page
  await page.goto(`/invite/accept#token=${token}`);
  await page.getByLabel('New password').fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', { name: 'Set password' }).click();
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth);

/** Tap target at least 44 px high (the width of a full-width control is not the issue). */
async function expectTapTarget(locator: Locator, label: string): Promise<void> {
  await expect(locator, label).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} has a box`).not.toBeNull();
  expect(box!.height, `${label} is at least 44 px high`).toBeGreaterThanOrEqual(43.5);
}

async function createInstitution(page: Page, i: { name: string; slug: string; email: string }): Promise<void> {
  await page.getByRole('button', { name: 'New institution' }).click();
  await page.getByLabel('Name', { exact: true }).fill(i.name);
  await page.getByLabel('Slug').fill(i.slug);
  await page.getByLabel('First admin email').fill(i.email);
  await page.getByRole('button', { name: 'Create and invite' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'An invite was sent' })).toBeVisible();
}

test.describe.serial('iGARO platform admin screens (T-099 / T-100)', () => {
  let platform: BrowserContext;
  let admin: BrowserContext;
  let anon: BrowserContext;
  let platformPage: Page;
  let adminPage: Page;
  let anonPage: Page;

  test.beforeAll(async ({ browser }) => {
    platform = await browser.newContext({ baseURL });
    admin = await browser.newContext({ baseURL });
    anon = await browser.newContext({ baseURL });
    platformPage = await platform.newPage();
    adminPage = await admin.newPage();
    anonPage = await anon.newPage();
  });
  test.afterAll(async () => {
    await Promise.all([platform?.close(), admin?.close(), anon?.close()]);
  });

  test('1. stats tiles are visible and two institutions can be created', async () => {
    await login(platformPage, need('E2E_PLATFORM_EMAIL'), need('E2E_PLATFORM_PASSWORD'));
    await platformPage.goto('/dashboard/platform');
    const tiles = platformPage.getByRole('region', { name: 'Platform figures' });
    await expect(tiles).toBeVisible();
    await expect(tiles.locator('[data-tile]')).toHaveCount(4);
    for (const label of ['Institutions', 'Credentials', 'Scans in 7 days', 'Forgery alerts in 30 days']) {
      await expect(tiles.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(platformPage.getByRole('region', { name: 'Forgery alerts' })).toBeVisible();

    await createInstitution(platformPage, s.a);
    await createInstitution(platformPage, s.b);
  });

  test('2. institution B admin accepts the invite, creates a type and a holder, issues a credential', async () => {
    const link = inviteToken(await firstMessageText(`to:"${s.b.email}"`));
    await acceptInvite(adminPage, link, s.b.password);
    await expect(adminPage.getByText('Your password is set.')).toBeVisible();
    await login(adminPage, s.b.email, s.b.password);

    await adminPage.goto('/dashboard/types');
    await adminPage.getByRole('button', { name: 'New type' }).click();
    await adminPage.getByLabel('Code', { exact: true }).fill(s.typeCode);
    await adminPage.getByLabel('Name', { exact: true }).fill(s.typeName);
    await adminPage.getByLabel('Default validity in days (optional)').fill('365');
    await adminPage.getByLabel('Key', { exact: true }).fill('program');
    await adminPage.getByLabel('Label', { exact: true }).fill('Programme');
    await adminPage.getByLabel('Required').check();
    await adminPage.getByRole('button', { name: 'Create type' }).click();
    await expect(adminPage.getByRole('row', { name: new RegExp(s.typeCode) })).toBeVisible();

    await adminPage.goto('/dashboard/holders');
    await adminPage.getByRole('button', { name: 'New holder' }).click();
    await adminPage.getByLabel('Full name').fill(s.holderName);
    await adminPage.getByLabel('External ID (optional)').fill(s.holderExt);
    await adminPage.getByRole('button', { name: 'Save' }).click();
    const row = adminPage.getByRole('row', { name: new RegExp(s.holderExt) });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Edit' }).click();
    await adminPage.locator('#photo').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png(70) });
    await expect(adminPage.getByText(`Photo saved for ${s.holderName}.`)).toBeVisible();

    await adminPage.goto('/dashboard/credentials/new');
    await adminPage.locator('#holder').selectOption({ label: `${s.holderName} (${s.holderExt})` });
    await adminPage.locator('#type').selectOption(s.typeCode);
    await adminPage.getByLabel('Programme (required)').fill('Platform Studies');
    await adminPage.getByRole('button', { name: 'Issue credential' }).click();
    await expect(heading(adminPage, 'Credential issued')).toBeVisible();
    s.token = lastSegment((await adminPage.locator('a[href^="/v/"]').getAttribute('href'))!);
    expect(/^[A-Za-z0-9_-]{22}$/.test(s.token), 'the verification token has the expected shape').toBe(true);

    await anonPage.goto(`/v/${s.token}`);
    await expect(heading(anonPage, 'VERIFIED')).toBeVisible();
  });

  test('3. search finds an institution by name and by slug; a miss shows an empty state; the detail page opens', async () => {
    await platformPage.goto('/dashboard/platform');
    const box = platformPage.getByLabel('Search institutions');

    await box.fill(s.a.name);
    await expect(platformPage.getByRole('row', { name: new RegExp(s.a.slug) })).toBeVisible();
    await expect(platformPage.getByRole('row', { name: new RegExp(s.b.slug) })).toHaveCount(0);

    await box.fill(s.b.slug.toUpperCase()); // case-insensitive
    await expect(platformPage.getByRole('row', { name: new RegExp(s.b.slug) })).toBeVisible();
    await expect(platformPage.getByRole('row', { name: new RegExp(s.a.slug) })).toHaveCount(0);

    await box.fill(`no-such-institution-${run}`);
    await expect(platformPage.getByText('No institutions match your search.')).toBeVisible();

    await box.fill(s.a.slug);
    const rowA = platformPage.getByRole('row', { name: new RegExp(s.a.slug) });
    await expect(rowA).toBeVisible();
    await expect(rowA.getByText('Pending')).toBeVisible(); // first admin has not accepted yet
    await rowA.getByRole('link', { name: `Open ${s.a.name}` }).click();
    await expect(platformPage).toHaveURL(/\/dashboard\/platform\/institutions\/[0-9a-f-]{36}$/);
    s.a.id = lastSegment(platformPage.url());
    await expect(heading(platformPage, s.a.name)).toBeVisible();
    await expect(platformPage.getByText(s.a.slug, { exact: true })).toBeVisible();
    await expect(heading(platformPage, 'Admins')).toBeVisible();
    await expect(heading(platformPage, 'Signing key')).toBeVisible();
    await expect(heading(platformPage, 'History')).toBeVisible();
    await expect(platformPage.getByText(s.a.email)).toBeVisible();
    // Platform admins see ids and counts only: no holder data of institution B on any platform page.
    expect((await platformPage.content()).includes(s.holderName), 'no holder data of another institution on the platform page').toBe(false);
  });

  test('4. the platform pages work at 375 px: no sideways scroll, cards, 44 px tap targets, dialog fits', async ({ browser }) => {
    const phone = await browser.newContext({ baseURL, viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await login(page, need('E2E_PLATFORM_EMAIL'), need('E2E_PLATFORM_PASSWORD'));

      await page.goto('/dashboard/platform');
      await expect(page.getByRole('region', { name: 'Platform figures' })).toBeVisible();
      expect(await noSidewaysScroll(page), 'platform list: no sideways scroll').toBe(true);
      // Tiles are 2 x 2: the first two share a row, the third sits below.
      const tiles = page.locator('[data-tile]');
      const [t0, t1, t2] = await Promise.all([0, 1, 2].map((n) => tiles.nth(n).boundingBox()));
      expect(Math.abs(t0!.y - t1!.y)).toBeLessThan(2);
      expect(t2!.y).toBeGreaterThan(t0!.y + 20);
      await expectTapTarget(page.getByRole('button', { name: 'New institution' }), 'New institution button');
      // Below 640 px the table is replaced by tappable cards.
      await expect(page.getByRole('table')).toHaveCount(0);
      await page.getByLabel('Search institutions').fill(s.a.slug);
      const card = page.getByRole('link', { name: `Open ${s.a.name}` });
      await expectTapTarget(card, 'institution card');
      expect(await noSidewaysScroll(page), 'filtered list: no sideways scroll').toBe(true);

      await card.click();
      await expect(page).toHaveURL(/\/dashboard\/platform\/institutions\/[0-9a-f-]{36}$/);
      await expect(heading(page, s.a.name)).toBeVisible();
      expect(await noSidewaysScroll(page), 'detail: no sideways scroll').toBe(true);
      await expectTapTarget(page.getByRole('link', { name: /Back to institutions/ }), 'back link');
      await expectTapTarget(page.getByRole('button', { name: `Resend invite to ${s.a.email}` }), 'Resend invite');
      const suspend = page.getByRole('button', { name: 'Suspend institution' });
      await expectTapTarget(suspend, 'Suspend institution');

      await suspend.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      expect(await noSidewaysScroll(page), 'suspend dialog: no sideways scroll').toBe(true);
      const dbox = await dialog.boundingBox();
      expect(dbox!.x).toBeGreaterThanOrEqual(0);
      expect(dbox!.x + dbox!.width).toBeLessThanOrEqual(375);
      await expectTapTarget(dialog.getByRole('button', { name: 'Cancel' }), 'dialog Cancel');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
    } finally {
      await phone.close();
    }
  });

  test('5. resend invite: a new email arrives, the old link fails, the new link works', async () => {
    await platformPage.goto(`/dashboard/platform/institutions/${s.a.id}`);
    // First email (from creation).
    const before = await waitForMessages(`to:"${s.a.email}"`, 1);
    s.oldInviteIds = before.messages.map((m) => m.ID);
    s.oldInviteToken = inviteToken(await messageText(s.oldInviteIds[0]!));

    await platformPage.getByRole('button', { name: `Resend invite to ${s.a.email}` }).click();
    await expect(platformPage.getByTestId('toast')).toContainText(`A new invite was sent to ${s.a.email}`);

    // A new message, distinct from the earlier one(s).
    let fresh = '';
    await expect(async () => {
      const r = await search(`to:"${s.a.email}"`);
      fresh = r.messages.map((m) => m.ID).find((id) => !s.oldInviteIds.includes(id)) ?? '';
      expect(fresh !== '', 'a new invite email arrived').toBe(true);
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    const newToken = inviteToken(await messageText(fresh));
    expect(newToken !== s.oldInviteToken, 'the resent invite carries a different token').toBe(true);

    const p = await platform.newPage(); // the old link must fail ...
    await acceptInvite(p, s.oldInviteToken, s.a.password);
    await expect(p.getByRole('alert')).toBeVisible();
    await expect(p.getByText('Your password is set.')).toHaveCount(0);
    // ... and the new one works.
    await acceptInvite(p, newToken, s.a.password);
    await expect(p.getByText('Your password is set.')).toBeVisible();
    await p.close();

    // Once accepted there is nothing left to resend.
    await platformPage.reload();
    await expect(platformPage.getByText('Accepted').first()).toBeVisible();
    await expect(platformPage.getByRole('button', { name: /Resend invite/ })).toHaveCount(0);
  });

  test('6. suspend needs a reason and the typed slug; then the credential shows VALID, WITH WARNING', async ({ browser }) => {
    // Find B through the list, like an operator would.
    await platformPage.goto('/dashboard/platform');
    await platformPage.getByLabel('Search institutions').fill(s.b.slug);
    await platformPage.getByRole('row', { name: new RegExp(s.b.slug) }).getByRole('link', { name: `Open ${s.b.name}` }).click();
    await expect(heading(platformPage, s.b.name)).toBeVisible();
    s.b.id = lastSegment(platformPage.url());

    await platformPage.getByRole('button', { name: 'Suspend institution' }).click();
    const dialog = platformPage.getByRole('alertdialog');
    await expect(dialog.getByRole('heading', { name: `Suspend ${s.b.name}?` })).toBeVisible();
    await expect(dialog).toContainText('valid, with warning');
    const confirm = dialog.getByRole('button', { name: 'Suspend institution' });
    await expect(confirm).toBeDisabled(); // nothing typed yet

    await dialog.getByLabel(`Type ${s.b.slug} to confirm`).fill(s.b.slug);
    await expect(confirm, 'the slug alone is not enough: a reason is required').toBeDisabled();

    await dialog.getByLabel('Reason (saved in the audit log)').fill('E2E platform: demonstrating the suspension warning');
    await dialog.getByLabel(`Type ${s.b.slug} to confirm`).fill(`${s.b.slug}-x`);
    await expect(confirm, 'a mismatching slug is blocked').toBeDisabled();
    await dialog.getByLabel(`Type ${s.b.slug} to confirm`).fill(s.b.slug);
    await expect(confirm).toBeEnabled();
    await confirm.click();

    await expect(platformPage.getByTestId('toast')).toContainText('Institution suspended.');
    await expect(platformPage.getByText('E2E platform: demonstrating the suspension warning')).toBeVisible(); // History card

    await anonPage.goto(`/v/${s.token}`);
    await expect(heading(anonPage, 'VALID, WITH WARNING')).toBeVisible();

    // The institution's admin cannot sign in while suspended.
    const fresh = await browser.newContext({ baseURL });
    try {
      const page = await fresh.newPage();
      await page.goto('/login');
      await page.getByLabel('Email').fill(s.b.email);
      await page.getByLabel('Password').fill(s.b.password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await expect(page).not.toHaveURL(/\/dashboard/);
    } finally {
      await fresh.close();
    }
  });

  test('7. reactivate -> the credential is VERIFIED again', async () => {
    await platformPage.goto(`/dashboard/platform/institutions/${s.b.id}`);
    await platformPage.getByRole('button', { name: 'Reactivate institution' }).click();
    await platformPage.getByRole('alertdialog').getByRole('button', { name: 'Reactivate', exact: true }).click();
    await expect(platformPage.getByTestId('toast')).toContainText('Institution reactivated.');
    await anonPage.goto(`/v/${s.token}`);
    await expect(heading(anonPage, 'VERIFIED')).toBeVisible();
  });
});
