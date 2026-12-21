import { expect, test } from '@playwright/test';
import { BASE, READER_EMAIL, apiGet, createPage, login, open, uniq } from './helpers.ts';

test.skip(!READER_EMAIL, 'needs E2E_READER_EMAIL');
test.beforeEach(async ({ context }) => { await login(context); });

test('share) Todos en Acme = Sin acceso + reader as Puede ver, then Puede editar', async ({ browser, context, page }) => {
  test.skip(!(await apiGet<{ isAdmin?: boolean }>(context, '/api/me')).isAdmin, 'needs ADMIN_EMAILS=dev@example.com');
  const p = await createPage(context, `Compartida ${uniq()}`);
  await open(page, p.id);
  await page.getByRole('button', { name: 'Compartir' }).click();
  const share = page.getByTestId('share');
  await page.getByLabel('Acceso de Todos en Acme').selectOption('none');
  await expect(page.getByLabel('Acceso de Todos en Acme')).toHaveValue('none');
  await page.getByLabel('Correo para dar acceso').fill(READER_EMAIL!);
  await page.getByLabel('Nivel de la persona nueva').selectOption('view');
  await page.getByRole('button', { name: 'Invitar', exact: true }).click();
  await expect(share.getByText(READER_EMAIL!)).toBeVisible();

  const ctxR = await browser.newContext({ baseURL: BASE });
  await login(ctxR, READER_EMAIL);
  const r = await ctxR.newPage();
  await r.goto(`/p/${p.id}`);
  await expect(r.getByRole('heading', { level: 1 })).toContainText('Compartida');
  await expect(r.getByLabel('Título de la página')).toHaveCount(0);
  await expect(r.locator('.bn-editor[contenteditable="true"]')).toHaveCount(0);

  await page.getByLabel(`Acceso de ${READER_EMAIL}`).selectOption('edit');
  await expect(page.getByLabel(`Acceso de ${READER_EMAIL}`)).toHaveValue('edit');
  await r.reload();
  const ed = r.locator('.bn-editor[contenteditable="true"]').first();
  await expect(ed).toBeVisible();
  await ed.click();
  await r.keyboard.type(' escrito por lector');
  await expect(r.locator('.n-status')).toHaveText('Guardado');
  await ctxR.close();
});

test('share) phone: the popover fits without horizontal scroll', async ({ context, page }) => {
  const p = await createPage(context, `Móvil ${uniq()}`);
  await page.setViewportSize({ width: 375, height: 700 });
  await open(page, p.id);
  await page.getByRole('button', { name: 'Compartir' }).click();
  const pop = page.getByTestId('share');
  await expect(pop).toBeVisible();
  const box = (await pop.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('groups) admin creates a group, adds a person, shares a page with it, then deletes it', async ({ browser, context, page }) => {
  test.skip(!(await apiGet<{ isAdmin?: boolean }>(context, '/api/me')).isAdmin, 'needs ADMIN_EMAILS=dev@example.com');
  const name = `Grupo prueba ${uniq()}`;
  const p = await createPage(context, `Para grupo ${uniq()}`);
  await page.goto('/');
  await page.getByRole('button', { name: 'Configuración y miembros' }).click();
  const dlg = page.getByTestId('settings');
  await dlg.getByRole('button', { name: 'Grupos', exact: true }).click();
  await dlg.getByRole('button', { name: 'Crear grupo' }).click();
  await dlg.getByLabel('Nombre del grupo nuevo').fill(name);
  await dlg.getByRole('button', { name: 'Crear', exact: true }).click();
  await dlg.getByLabel(`Correo para agregar a ${name}`).fill(READER_EMAIL!);
  await dlg.getByRole('button', { name: 'Agregar', exact: true }).click();
  await expect(dlg.getByRole('button', { name: `${name}, 1 persona` })).toBeVisible();
  await page.keyboard.press('Escape');

  // share the page only with the group: the reader (a member) can edit
  await open(page, p.id);
  await page.getByRole('button', { name: 'Compartir' }).click();
  await page.getByLabel('Acceso de Todos en Acme').selectOption('none');
  await page.getByLabel('Correo para dar acceso').fill(name.slice(0, 12));
  await page.getByRole('option', { name: new RegExp(name) }).click();
  await page.getByLabel('Nivel de la persona nueva').selectOption('edit');
  await page.getByRole('button', { name: 'Invitar', exact: true }).click();
  await expect(page.getByLabel(`Acceso de ${name}`)).toHaveValue('edit');
  const ctxR = await browser.newContext({ baseURL: BASE });
  await login(ctxR, READER_EMAIL);
  const r = await ctxR.newPage();
  await r.goto(`/p/${p.id}`);
  await expect(r.locator('.bn-editor[contenteditable="true"]').first()).toBeVisible();
  await page.keyboard.press('Escape');

  // delete the group from its row: the member loses access
  await page.getByRole('button', { name: 'Configuración y miembros' }).click();
  await dlg.getByRole('button', { name: 'Grupos', exact: true }).click();
  page.once('dialog', (d) => void d.accept());
  await dlg.getByRole('button', { name: `Eliminar el grupo ${name}` }).click();
  await expect(dlg.locator('.n-grp', { hasText: name })).toHaveCount(0);
  await r.reload();
  await expect(r.getByTestId('not-found')).toBeVisible();
  await ctxR.close();
});
