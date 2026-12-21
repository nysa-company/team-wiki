import { expect, test } from '@playwright/test';
import { BASE, createPage, login, open, uniq } from './helpers.ts';

test.beforeEach(({ context }) => login(context));

test('lang-a) switching to English reloads in English, keeps the page and the unsaved edit, and stays after a reload', async ({ context, page }) => {
  const p = await createPage(context, `Idioma ${uniq()}`);
  await open(page, p.id);
  await page.getByLabel('Título de la página').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' listo');
  await page.getByLabel('Idioma', { exact: true }).selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByLabel('Page title')).toContainText('listo');
  await expect(page.getByRole('button', { name: 'New page' })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Settings & members')).toBeVisible();
  await page.getByLabel('Language', { exact: true }).selectOption('es');
  await expect(page.getByText('Configuración y miembros')).toBeVisible();
});

test('lang-b) an own name shows on pages while the stored value stays; empty goes back', async ({ context, page }) => {
  await context.request.put('/api/settings', { data: { labels: { Vigente: '' } }, headers: { origin: BASE } });
  const p = await createPage(context, `Nombres ${uniq()}`);
  await open(page, p.id);
  const rename = async (key: string, value: string) => {
    await page.getByText('Configuración y miembros').click();
    await page.getByRole('button', { name: 'Nombres', exact: true }).click();
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.ok());
    await page.getByLabel(`Nombre para «${key}»`).fill(value);
    await page.keyboard.press('Enter');
    await saved;
    await page.keyboard.press('Escape');
  };
  await rename('Vigente', 'Publicada');
  await page.getByText('＋ Agregar una propiedad').click();
  await page.getByRole('button', { name: 'Estado' }).click();
  await page.getByRole('button', { name: 'Publicada' }).click();
  await expect(page.locator('.n-prop-select')).toContainText('Publicada');
  await expect.poll(async () => (await (await context.request.get(`/api/pages/${p.id}`)).json()).props.Estado).toBe('Vigente');
  await rename('Vigente', '');
  await expect(page.locator('.n-prop-select')).toContainText('Vigente');
});

test('lang-c) an admin picks the home page from the page menu and clears it', async ({ context, page }) => {
  const p = await createPage(context, `Inicio ${uniq()}`);
  const home = async () => (await (await context.request.get('/api/me')).json()).homePageId;
  await open(page, p.id);
  await page.locator('.n-more').click();
  await page.getByText('Usar como página de inicio').click();
  await expect.poll(home).toBe(p.id);
  await page.locator('.n-more').click();
  await page.getByText('✓ Página de inicio').click();
  await expect.poll(home).not.toBe(p.id);
});
