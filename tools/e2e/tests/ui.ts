// Shared UI steps for the specs (T-144): the screens changed since the first live run, so they live in one place.
import { expect, type Page } from '@playwright/test';

/**
 * Institution admins must accept the Terms after the first sign-in (the gate replaces the dashboard). On later sign-ins
 * of the same user the gate is not shown, so a missing checkbox is fine; a present one is always accepted.
 */
export async function acceptTermsIfShown(page: Page): Promise<void> {
  const box = page.getByLabel('I have read and accept the Terms of Service.');
  const shown = await box.waitFor({ state: 'visible', timeout: 5_000 }).then(
    () => true,
    () => false,
  );
  if (!shown) return;
  await box.check();
  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(box).toHaveCount(0);
}

/** From the holders list: open the holder profile, press Edit, upload the photo through `#photo`. */
export async function addHolderPhoto(
  page: Page,
  holder: { name: string; ext: string },
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  const row = page.getByRole('row', { name: new RegExp(holder.ext) });
  await expect(row).toBeVisible();
  await row.getByRole('link', { name: holder.name }).click();
  await expect(page).toHaveURL(/\/dashboard\/holders\/[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#photo').setInputFiles(file);
  await expect(page.getByText(`Photo saved for ${holder.name}.`)).toBeVisible();
}

/**
 * Branding > Theme tab. Logo through the "Upload logo" drop zone, colours with "Save theme", then card title and the
 * public fields with "Save". `publicFields` are the checkbox labels (for example "Credential attributes", "Photo").
 */
export async function brand(
  page: Page,
  o: { logo?: { name: string; mimeType: string; buffer: Buffer }; cardTitle?: string; colours?: { primary: string; secondary: string }; publicFields?: string[] },
): Promise<void> {
  await page.goto('/dashboard/branding');
  if (o.logo) {
    await page.locator('label', { hasText: 'Upload logo' }).locator('input[type=file]').setInputFiles(o.logo);
    await expect(page.getByText('Logo saved.')).toBeVisible();
  }
  if (o.colours) {
    await page.locator('#theme-primaryColor').fill(o.colours.primary);
    await page.locator('#theme-secondaryColor').fill(o.colours.secondary);
    await page.getByRole('button', { name: 'Save theme' }).click();
    await expect(page.getByRole('status').filter({ hasText: /Theme saved\./ })).toBeVisible();
  }
  if (o.cardTitle !== undefined || o.publicFields?.length) {
    if (o.cardTitle !== undefined) await page.getByLabel('Card title').fill(o.cardTitle);
    for (const f of o.publicFields ?? []) await page.getByLabel(f, { exact: true }).check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /\bSaved\./ })).toBeVisible();
  }
}
