// iGARO holder erasure E2E (T-110, ADR 0069, docs/acceptance/holder-erasure.md E1, E11, E14b, E20, E22, E23).
// One ordered story against a running stack; read tools/e2e/README.md for the environment (own database, ADR 0068).
//
// Self-contained and independent of demo.spec.ts: it creates its own institution (unique per run), admin, type, holder with
// a photo and one credential, then:
//   issue -> scan VERIFIED -> erase dialog at 375 px (no sideways scroll, 44 px targets, confirm disabled until right) ->
//   erase through the UI (reason, password, typed name) -> scan shows REVOKED + "Holder data erased at the institution's
//   request." with no name and no photo -> holder link 404 -> no address serves credential.json any more; igaro-verify on
//   the holder's copy taken before the erasure: VALID, exit 0 (ADR 0091; the ERASED tombstone comes from the export).
// The run skips with a message when the E2E platform admin variables are missing (the Playwright globalSetup, which every
// spec shares, additionally demands E2E_DATABASE_URL). The CLI step needs the built verifier (see README, T-110).
// Generated values only; tokens, passwords and mail bodies are never printed.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { png } from './fixtures.js';
import { firstMessageText } from './mailpit.js';
import { acceptTermsIfShown, addHolderPhoto, brand } from './ui.js';

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000';
const missing = ['E2E_PLATFORM_EMAIL', 'E2E_PLATFORM_PASSWORD'].filter((n) => !process.env[n]);
const cliBin = fileURLToPath(new URL('../../verify-cli/dist/bin.js', import.meta.url));

const id = randomBytes(4).toString('hex');
const s = {
  instName: `E2E Erasure ${id}`,
  slug: `e2e-er-${id}`,
  adminEmail: `admin-er-${id}@e2e.test`,
  adminPassword: `E2e-${randomBytes(12).toString('base64url')}`,
  // A name nobody else has, so "does not appear anywhere" is a real check.
  holderName: `Zebulon Quillfeather ${id}`,
  holderExt: `zq-${id}`, // not part of the institution slug (e2e-er-<id>), so a row or link match cannot hit the wrong thing
  holderEmail: `holder-er-${id}@e2e.test`,
  typeCode: `ERASE_${id.toUpperCase()}`,
  typeName: `Erasure Type ${id}`,
  credId: '',
  /** The holder's signed file, taken through the holder link BEFORE the erasure (ADR 0091). */
  holderFile: '',
  token: '',
  holderLink: '',
  profileUrl: '',
};

const heading = (page: Page, text: string) => page.getByRole('heading', { name: text, exact: true });
const lastSegment = (url: string): string => new URL(url, baseURL).pathname.split('/').filter(Boolean).pop()!;
const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth);

/** Tap target at least 44 px high. */
async function expectTapTarget(locator: Locator, label: string): Promise<void> {
  await expect(locator, label).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} has a box`).not.toBeNull();
  expect(box!.height, `${label} is at least 44 px high`).toBeGreaterThanOrEqual(43.5);
}

async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test.describe.serial('iGARO holder erasure (ADR 0069)', () => {
  test.skip(missing.length > 0, `holder erasure E2E skipped: ${missing.join(', ')} not set (a running stack and the e2e database are required, see tools/e2e/README.md)`);

  let platform: BrowserContext;
  let admin: BrowserContext;
  let anon: BrowserContext;
  let platformPage: Page;
  let adminPage: Page;
  let anonPage: Page;
  const tmp = mkdtempSync(join(tmpdir(), 'igaro-e2e-erasure-'));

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
    rmSync(tmp, { recursive: true, force: true });
  });

  const expectVerify = async (label: string) => {
    await anonPage.goto(`/v/${s.token}`);
    await expect(heading(anonPage, label)).toBeVisible();
  };

  test('1. set up: institution, admin, type, holder with a photo, one issued credential', async () => {
    await login(platformPage, process.env.E2E_PLATFORM_EMAIL!, process.env.E2E_PLATFORM_PASSWORD!);
    await platformPage.goto('/dashboard/platform');
    await platformPage.getByRole('button', { name: 'New institution' }).click();
    await platformPage.getByLabel('Name', { exact: true }).fill(s.instName);
    await platformPage.getByLabel('Slug').fill(s.slug);
    await platformPage.getByLabel('First admin email').fill(s.adminEmail);
    await platformPage.getByRole('button', { name: 'Create and invite' }).click();
    await expect(platformPage.getByRole('status').filter({ hasText: 'An invite was sent' })).toBeVisible();

    const text = await firstMessageText(`to:"${s.adminEmail}"`);
    const link = /\/invite\/accept#token=([A-Za-z0-9_-]+)/.exec(text);
    expect(link, 'the invite email carries an accept link').not.toBeNull();
    await adminPage.goto(`/invite/accept#token=${link![1]}`);
    await adminPage.getByLabel('New password').fill(s.adminPassword);
    await adminPage.getByLabel('Confirm password').fill(s.adminPassword);
    await adminPage.getByRole('button', { name: 'Set password' }).click();
    await expect(adminPage.getByText('Your password is set.')).toBeVisible();
    await login(adminPage, s.adminEmail, s.adminPassword);
    await acceptTermsIfShown(adminPage);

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
    await adminPage.getByLabel('Email (optional)').fill(s.holderEmail);
    await adminPage.getByRole('button', { name: 'Save' }).click();
    await addHolderPhoto(adminPage, { name: s.holderName, ext: s.holderExt }, { name: 'photo.png', mimeType: 'image/png', buffer: png(120) });
    // The photo is not public by default: show it on the scan page, or /v/:token/photo would answer 404 before the erasure too.
    await brand(adminPage, { publicFields: ['Photo'] });

    await adminPage.goto('/dashboard/credentials/new');
    await adminPage.locator('#holder').selectOption({ label: `${s.holderName} (${s.holderExt})` });
    await adminPage.locator('#type').selectOption(s.typeCode);
    await adminPage.getByLabel('Programme (required)').fill('Astrophysics');
    await adminPage.getByRole('button', { name: 'Issue credential' }).click();
    await expect(heading(adminPage, 'Credential issued')).toBeVisible();
    s.token = lastSegment((await adminPage.locator('a[href^="/v/"]').getAttribute('href'))!);
    s.holderLink = (await adminPage.locator('a[href^="/h/"]').getAttribute('href'))!;
    await adminPage.getByRole('link', { name: 'Open credential' }).click();
    await expect(adminPage).toHaveURL(/\/dashboard\/credentials\/[0-9a-f-]{36}$/);
    s.credId = lastSegment(adminPage.url());
  });

  test('2. the QR URL shows VERIFIED with the holder name and photo', async () => {
    await expectVerify('VERIFIED');
    await expect(anonPage.getByText(s.holderName).first()).toBeVisible();
    expect((await anon.request.get(`/v/${s.token}/photo`)).status()).toBe(200);
    // The holder page works before the erasure.
    await anonPage.goto(s.holderLink);
    await expect(heading(anonPage, s.holderName)).toBeVisible();
    // The holder takes the signed file now: after the erasure no address serves it any more (ADR 0091).
    const file = await anon.request.get(`/h/${lastSegment(s.holderLink)}/credential.json`);
    expect(file.status()).toBe(200);
    s.holderFile = await file.text();
    expect(JSON.parse(s.holderFile)).toMatchObject({ erased: false });
  });

  test('3. the erase dialog works at 375 px: no sideways scroll, 44 px targets, confirm disabled until reason, password and name are right (E22)', async ({ browser }) => {
    const phone = await browser.newContext({ baseURL, viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await login(page, s.adminEmail, s.adminPassword);
      await page.goto('/dashboard/holders');
      await page.getByRole('link', { name: new RegExp(s.holderName) }).first().click();
      await expect(page).toHaveURL(/\/dashboard\/holders\/[0-9a-f-]{36}$/);
      s.profileUrl = new URL(page.url()).pathname;
      expect(await noSidewaysScroll(page), 'profile: no sideways scroll').toBe(true);

      const open = page.getByRole('button', { name: 'Erase holder', exact: true });
      await open.scrollIntoViewIfNeeded();
      await expectTapTarget(open, 'Erase holder button');
      await open.click();
      const dialog = page.getByRole('dialog', { name: 'Erase this holder?' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText('This cannot be undone.')).toBeVisible();
      await expect(dialog.getByText(/1 active credential is revoked/)).toBeVisible();
      expect(await noSidewaysScroll(page), 'dialog: no sideways scroll').toBe(true);
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);

      const radios = dialog.getByRole('radio');
      await expect(radios).toHaveCount(3);
      for (let i = 0; i < 3; i++) await expectTapTarget(dialog.locator('label').filter({ has: page.getByRole('radio') }).nth(i), `reason ${i + 1}`);
      const confirm = dialog.getByRole('button', { name: 'Erase holder permanently' });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await confirm.scrollIntoViewIfNeeded();
      await expectTapTarget(confirm, 'confirm button');
      await expectTapTarget(cancel, 'Cancel button');
      const password = dialog.getByLabel('Your password');
      const typed = dialog.getByLabel(/Type the holder's full name to confirm/);
      await expectTapTarget(password, 'password field');
      await expectTapTarget(typed, 'name field');

      // The button stays disabled until all three are right.
      await expect(confirm).toBeDisabled();
      await dialog.getByRole('radio').first().check();
      await password.fill(s.adminPassword);
      await typed.fill('Somebody Else');
      await expect(confirm).toBeDisabled();
      await expect(dialog.getByText(/does not match/)).toBeVisible();
      await typed.fill(s.holderName.toUpperCase());
      await expect(confirm).toBeEnabled();
      expect(await noSidewaysScroll(page), 'dialog filled: no sideways scroll').toBe(true);

      await cancel.click(); // nothing is erased yet
      await expect(dialog).toHaveCount(0);
    } finally {
      await phone.close();
    }
    await expectVerify('VERIFIED');
  });

  test('4. a wrong password is refused and nothing changes; the right one erases the holder (E1, E2, E23)', async () => {
    await adminPage.goto(s.profileUrl);
    await adminPage.getByRole('button', { name: 'Erase holder', exact: true }).click();
    const dialog = adminPage.getByRole('dialog', { name: 'Erase this holder?' });
    await dialog.getByText('The holder asked for it', { exact: true }).click(); // the label, relative to the dialog
    await dialog.getByLabel('Your password').fill('definitely-the-wrong-password');
    await dialog.getByLabel(/Type the holder's full name to confirm/).fill(s.holderName);
    await dialog.getByRole('button', { name: 'Erase holder permanently' }).click();
    await expect(dialog.getByRole('alert').first()).toBeVisible();
    await expect(dialog).toBeVisible(); // still open, the holder is not erased
    await expectVerify('VERIFIED');

    await adminPage.goto(s.profileUrl);
    await adminPage.getByRole('button', { name: 'Erase holder', exact: true }).click();
    await dialog.getByText('The holder asked for it', { exact: true }).click();
    await dialog.getByLabel('Your password').fill(s.adminPassword);
    await dialog.getByLabel(/Type the holder's full name to confirm/).fill(`  ${s.holderName.toUpperCase()}  `);
    await dialog.getByRole('button', { name: 'Erase holder permanently' }).click();
    await expect(adminPage.getByText(/The holder was erased\. 1 credential was revoked/)).toBeVisible();
    await expect(adminPage.getByTestId('erased-badge')).toBeVisible();
    await expect(adminPage.getByRole('button', { name: 'Erase holder', exact: true })).toHaveCount(0);
    expect(await adminPage.content(), 'the profile shows no personal data after the erasure').not.toContain(s.holderName);
    expect(await adminPage.content()).not.toContain(s.holderEmail);
  });

  test('5. the QR URL now shows REVOKED and the erased line, with no name and no photo (E11)', async () => {
    await expectVerify('REVOKED');
    await expect(anonPage.getByText("Holder data erased at the institution's request.")).toBeVisible();
    const html = await anonPage.content();
    for (const gone of [s.holderName, s.holderExt, s.holderEmail, 'Astrophysics']) expect(html, 'the page shows no personal data').not.toContain(gone);
    await expect(anonPage.locator('img[src*="/photo"]')).toHaveCount(0);
    expect((await anon.request.get(`/v/${s.token}/photo`)).status()).toBe(404);
    // The API says the same, in data form.
    const body = (await (await anon.request.get(`/api/v1/verify/${s.token}`)).json()) as { result: string; holder: unknown; erasedAt: string | null; proof?: { payloadErased?: boolean } };
    expect(body.result).toBe('REVOKED');
    expect(body.holder).toBeNull();
    expect(body.erasedAt).not.toBeNull();
    expect(body.proof?.payloadErased).toBe(true);
  });

  test('6. the holder link is the uniform 404 (E14b)', async () => {
    await anonPage.goto(s.holderLink);
    await expect(heading(anonPage, 'LINK NOT FOUND')).toBeVisible();
    expect(await anonPage.content()).not.toContain(s.holderName);
    expect((await anon.request.get(`/api/v1/holder/${lastSegment(s.holderLink)}`)).status()).toBe(404);
  });

  test('7. no address serves the file after the erasure; the holder\'s own copy still verifies offline, exit 0 (E20, ADR 0091)', async () => {
    // After the erasure neither the old public address nor the holder address returns anything (uniform 404, no hint).
    expect((await anon.request.get(`/api/v1/verify/${s.token}/credential.json`)).status()).toBe(404);
    expect((await anon.request.get(`/api/v1/holder/${lastSegment(s.holderLink)}/credential.json`)).status()).toBe(404);
    expect((await anon.request.get(`/h/${lastSegment(s.holderLink)}/credential.json`)).status()).toBe(404);
    // The file is not on the public scan page either.
    await anonPage.goto(`/v/${s.token}`);
    await expect(anonPage.getByRole('link', { name: /credential\.json/ })).toHaveCount(0);

    // The tombstone (ERASED, exit 5) comes only from the institution export; that path is covered by
    // pnpm --filter @igaro/api test (src/erasure-qa.test.ts) and the CLI tests. Here: the copy taken before the erasure.
    test.skip(!existsSync(cliBin), 'igaro-verify is not built: run "pnpm --filter @igaro/verify-cli build" first (tools/verify-cli/dist/bin.js)');
    expect(s.holderFile, 'step 2 took the file before the erasure').not.toBe('');
    const keys = await anon.request.get(`/i/${s.slug}/keys.json`);
    expect(keys.status()).toBe(200);
    const credText = s.holderFile;
    writeFileSync(join(tmp, 'credential.json'), credText);
    writeFileSync(join(tmp, 'keys.json'), await keys.text());

    const exec = promisify(execFile);
    const verifier = async (file: string): Promise<{ code: number; out: string }> => {
      try {
        const r = await exec(process.execPath, [cliBin, file, '--keys', join(tmp, 'keys.json'), '--json'], { env: { PATH: process.env.PATH ?? '' } });
        return { code: 0, out: r.stdout };
      } catch (e) {
        const x = e as { code?: number; stdout?: string };
        return { code: typeof x.code === 'number' ? x.code : -1, out: x.stdout ?? '' };
      }
    };
    const ok = await verifier(join(tmp, 'credential.json'));
    expect(ok.code).toBe(0);
    expect((JSON.parse(ok.out) as { result: string }).result).toBe('VALID');

    // One flipped character of the signed dataHash fails.
    const doc = JSON.parse(credText) as { dataHash: string };
    doc.dataHash = (doc.dataHash.startsWith('a') ? 'b' : 'a') + doc.dataHash.slice(1);
    writeFileSync(join(tmp, 'changed.json'), JSON.stringify(doc));
    expect((await verifier(join(tmp, 'changed.json'))).code).toBe(1);
  });

  test('8. erasing again is refused, and the erased profile and lists show "Erased holder" (E2d, E23)', async () => {
    const me = (await (await admin.request.get('/api/v1/auth/me')).json()) as { csrfToken: string };
    const holderId = lastSegment(s.profileUrl);
    const again = await admin.request.post(`/api/v1/holders/${holderId}/erase`, {
      headers: { 'x-csrf-token': me.csrfToken, 'content-type': 'application/json' },
      data: { password: s.adminPassword, confirmName: s.holderName, reasonCode: 'HOLDER_REQUEST' },
    });
    expect(again.status()).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('HOLDER_ERASED');
    await adminPage.goto(`/dashboard/credentials/${s.credId}`);
    await expect(adminPage.getByText('Erased holder').first()).toBeVisible();
    expect(await adminPage.content()).not.toContain(s.holderName);
  });
});
