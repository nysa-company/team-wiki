import { expect, test } from '@playwright/test';
import type { Column, Database, Row } from '../../shared/contract.ts';
import { BASE, apiGet, apiSend, createPageWithDb, login, open, uniq } from './helpers.ts';

test.beforeEach(async ({ context }) => { await login(context); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
async function upload(context: Parameters<typeof apiSend>[0], pageId: string, name: string, data: Buffer, type: string) {
  const r = await context.request.fetch(`/api/files?pageId=${pageId}&name=${encodeURIComponent(name)}`, { method: 'POST', data, headers: { origin: new URL(BASE).origin, 'content-type': type } });
  expect(r.ok()).toBeTruthy();
  return ((await r.json()).url as string).slice(5);
}
const patchDb = (context: Parameters<typeof apiSend>[0], db: Database, p: object) => apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, ...p });
const addRow = (context: Parameters<typeof apiSend>[0], dbId: string, cells: object) => apiSend<Row>(context, 'POST', `/api/databases/${dbId}/rows`, { cells });
const cols = (...c: Column[]) => c;

test('t-a) gallery view: cover from the body, title + max 3 properties, filters/sort/hidden apply, card opens the peek', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Galería ${uniq()}`);
  const db = await patchDb(context, db0, { columns: [...db0.columns, ...cols({ id: 'a', name: 'A', type: 'text' }, { id: 'b', name: 'B', type: 'text' }, { id: 'c', name: 'C', type: 'text' }, { id: 'd', name: 'D', type: 'text' })] });
  const fid = await upload(context, p.id, 'x.png', PNG, 'image/png');
  const r1 = await addRow(context, db.id, { [titleCol.id]: 'Con portada', a: 'a1', b: 'b1', c: 'c1', d: 'd1' });
  await apiSend(context, 'PATCH', `/api/rows/${r1.id}`, { version: r1.version, content: [{ type: 'paragraph', props: {}, content: [], children: [] }, { type: 'image', props: { url: `file:${fid}`, caption: '' }, children: [] }] });
  await addRow(context, db.id, { [titleCol.id]: 'Sin portada', a: 'a2' });
  await addRow(context, db.id, { [titleCol.id]: 'Zeta', a: 'a3' });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await grid.getByRole('button', { name: 'Agregar vista' }).click();
  await expect(page.getByText('Nueva vista')).toBeVisible();
  await page.getByRole('button', { name: /Galería/ }).click();
  const g = grid.getByTestId('gallery');
  await expect(g.locator('[data-card]')).toHaveCount(3);
  const card = g.locator('[data-card]', { hasText: 'Con portada' });
  await expect(card.locator('img.n-gcover')).toHaveAttribute('src', `/api/files/${fid}`);
  await expect(g.locator('[data-card]', { hasText: 'Sin portada' }).locator('img')).toHaveCount(0);
  await expect(card.locator('.n-card-text')).toHaveCount(3); // 4 props filled, only 3 shown
  await expect(card).toContainText('a1'); await expect(card).not.toContainText('d1');
  // hide A: B, C, D move up
  await grid.getByRole('button', { name: 'Propiedades' }).click();
  await page.locator('label.n-menu-item').filter({ hasText: /^\s*≡ A$/ }).getByRole('checkbox').uncheck();
  await page.keyboard.press('Escape');
  await expect(card).not.toContainText('a1'); await expect(card).toContainText('d1');
  // filter + sort
  await grid.getByRole('button', { name: 'Filtro' }).click();
  await page.getByRole('button', { name: /Agregar filtro/ }).click();
  await page.getByLabel('Valor').fill('portada');
  await page.keyboard.press('Escape');
  await expect(g.locator('[data-card]')).toHaveCount(2);
  await grid.getByRole('button', { name: /Ordenar/ }).click();
  await page.getByRole('button', { name: /Agregar orden/ }).click();
  await page.getByLabel('Dirección').selectOption('desc');
  await page.keyboard.press('Escape');
  await expect(g.locator('[data-card] .n-gtitle').first()).toHaveText('Sin portada');
  await card.click();
  await expect(page.getByTestId('peek')).toBeVisible();
  await expect(page.getByLabel('Título de la fila')).toHaveValue('Con portada');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).views.map((v) => v.type)).toEqual(['table', 'gallery']);
});

test('t-b) list view: compact rows with the chosen properties, opens the peek, new row', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Lista ${uniq()}`);
  const db = await patchDb(context, db0, { columns: [...db0.columns, ...cols({ id: 'a', name: 'Notas', type: 'text' }, { id: 'b', name: 'Otro', type: 'text' })], views: [...db0.views, { id: 'vl', name: 'Lista', type: 'list', hidden: ['b'] }] });
  await addRow(context, db.id, { [titleCol.id]: 'Uno', a: 'nota uno', b: 'oculto' });
  await addRow(context, db.id, { [titleCol.id]: 'Dos' });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await grid.getByRole('tab', { name: /Lista/ }).click();
  const l = grid.getByTestId('list');
  await expect(l.locator('[data-card]')).toHaveCount(2);
  await expect(l.locator('[data-card]').first()).toContainText('nota uno');
  await expect(l.locator('[data-card]').first()).not.toContainText('oculto');
  await l.locator('[data-card]').nth(1).click();
  await expect(page.getByLabel('Título de la fila')).toHaveValue('Dos');
  await page.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await grid.getByRole('button', { name: '＋ Nuevo' }).click();
  await expect(page.getByTestId('peek')).toBeVisible();
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows.length).toBe(3);
});

test('t-c) email and phone: links, validation, readers see links too', async ({ context, page, browser }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Contacto ${uniq()}`);
  const db = await patchDb(context, db0, { columns: [...db0.columns, ...cols({ id: 'e', name: 'Correo', type: 'email' }, { id: 'f', name: 'Tel', type: 'phone' })] });
  await addRow(context, db.id, { [titleCol.id]: 'Ana', e: 'ana@example.com', f: '+52 55 1234 5678' });
  await open(page, p.id);
  const row = page.locator('[data-row]').first();
  await expect(row.getByRole('link', { name: /Escribir a ana@example.com/ })).toHaveAttribute('href', 'mailto:ana@example.com');
  await expect(row.getByRole('link', { name: /Llamar a/ })).toHaveAttribute('href', 'tel:+525512345678');
  await row.getByLabel('Correo').fill('no-es-correo'); await page.keyboard.press('Enter');
  await expect(page.locator('.n-toast')).toContainText('Correo no válido');
  await expect(row.getByLabel('Correo')).toHaveValue('ana@example.com');
  await row.getByLabel('Correo').fill('bea@example.com'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.e).toBe('bea@example.com');
  const bad = await context.request.fetch(`/api/rows/${(await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].id}`, { method: 'PATCH', data: { version: 99, cells: { f: 'abc' } }, headers: { origin: new URL(BASE).origin } });
  expect(bad.status()).toBe(400);
  void browser;
});

test('t-d) files: upload from the cell, chips, image thumbnail, remove', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Archivos ${uniq()}`, ['Fila']);
  const db = await patchDb(context, db0, { columns: [...db0.columns, ...cols({ id: 'f', name: 'Adjuntos', type: 'files' })] });
  void titleCol;
  await open(page, p.id);
  const row = page.locator('[data-row]').first();
  await row.getByLabel('Subir archivos a Adjuntos').setInputFiles([
    { name: 'foto.png', mimeType: 'image/png', buffer: PNG },
    { name: 'informe.xlsx', mimeType: 'application/vnd.ms-excel', buffer: Buffer.from('hola') },
  ]);
  await expect(row.locator('.n-file-chip')).toHaveCount(2);
  await expect(row.locator('.n-file-chip', { hasText: 'foto.png' }).locator('img')).toBeVisible();
  await expect(row.locator('.n-file-chip', { hasText: 'informe.xlsx' }).locator('img')).toHaveCount(0);
  await expect(row.locator('.n-file-chip', { hasText: 'informe.xlsx' }).locator('a')).toHaveAttribute('href', /\/api\/files\//);
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.f).toHaveLength(2);
  await page.reload();
  await expect(page.locator('[data-row]').first().locator('.n-file-chip')).toHaveCount(2); // names come back from the server
  await page.locator('[data-row]').first().getByRole('button', { name: 'Quitar informe.xlsx' }).click();
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.f).toHaveLength(1);
});

test('t-e) relation: pick rows by search, titles shown, link opens the related row, filter by title', async ({ context, page }) => {
  const people = await createPageWithDb(context, `Personas ${uniq()}`, ['Ana Torres', 'Luis Pérez', 'Marta Ruiz']);
  const tasks = await createPageWithDb(context, `Tareas ${uniq()}`, ['Tarea 1', 'Tarea 2']);
  await patchDb(context, tasks.db, { columns: [...tasks.db.columns, ...cols({ id: 'r', name: 'Responsable', type: 'relation', relationDb: people.db.id })] });
  await open(page, tasks.page.id);
  const row = page.locator('[data-row]').first();
  await row.getByRole('button', { name: 'Editar Responsable' }).click();
  await page.getByLabel('Buscar fila relacionada').fill('luis');
  await expect(page.locator('button[role=option]')).toHaveCount(1);
  await page.getByRole('option', { name: /Luis Pérez/ }).click();
  await page.getByLabel('Buscar fila relacionada').fill('');
  await page.getByRole('option', { name: /Ana Torres/ }).click();
  await page.keyboard.press('Escape');
  await expect(row.locator('.n-rel-chip')).toHaveText(['Luis Pérez', 'Ana Torres']);
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${tasks.db.id}`)).rows[0].cells.r).toHaveLength(2);
  // the chip opens the related row on its own page
  await row.locator('a.n-rel-chip', { hasText: 'Luis' }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${people.page.id}\\?row=`));
  await expect(page.getByLabel('Título de la fila')).toHaveValue('Luis Pérez');
  // filter by related title
  await open(page, tasks.page.id);
  await page.getByTestId('database').getByRole('button', { name: 'Filtro' }).click();
  await page.getByRole('button', { name: /Agregar filtro/ }).click();
  await page.getByLabel('Columna').selectOption({ label: 'Responsable' });
  await page.getByLabel('Valor').fill('ana');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-row]')).toHaveCount(1);
});

test('t-f) formula: value, error cell, sort, formulas follow other properties', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Fórmula ${uniq()}`);
  const db = await patchDb(context, db0, { columns: [...db0.columns,
    ...cols({ id: 'n', name: 'Monto', type: 'number' },
      { id: 'f', name: 'Con IVA', type: 'formula', formula: 'round(prop("Monto") * 1.16, 1)' },
      { id: 'g', name: 'Nivel', type: 'formula', formula: 'if(prop("Monto") > 100, "Alto", "Bajo")' },
      { id: 'h', name: 'Roto', type: 'formula', formula: 'prop("No existe") +' })] });
  await addRow(context, db.id, { [titleCol.id]: 'Barato', n: 50 });
  await addRow(context, db.id, { [titleCol.id]: 'Caro', n: 200 });
  await open(page, p.id);
  const rows = page.locator('[data-row]');
  await expect(rows.nth(0).locator('[data-formula]').first()).toHaveText('58');
  await expect(rows.nth(1).locator('[data-formula]').first()).toHaveText('232');
  await expect(rows.nth(1)).toContainText('Alto');
  await expect(rows.nth(0)).toContainText('Bajo');
  await expect(rows.nth(0).locator('.n-formula-err')).toHaveText('Error');
  await rows.nth(0).getByLabel('Monto').fill('500'); await page.keyboard.press('Enter');
  await expect(rows.nth(0)).toContainText('Alto');
  // sort descending by the formula column (numbers compare as numbers)
  await page.getByTestId('database').getByRole('button', { name: 'Propiedad Con IVA' }).click();
  await page.getByRole('button', { name: /Ordenar descendente/ }).click();
  await expect(rows.nth(0).locator('.n-td-title')).toContainText('Barato'); // 580 > 232
  // editing the formula from the property menu
  await page.getByTestId('database').getByRole('button', { name: 'Propiedad Con IVA' }).click();
  await page.getByLabel('Fórmula', { exact: true }).fill('prop("Monto") * 2'); await page.getByLabel('Nombre de la propiedad').click();
  await expect(rows.nth(0).locator('[data-formula]').first()).toHaveText('1000');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).columns.find((c) => c.id === 'f')?.formula).toBe('prop("Monto") * 2');
});

test('t-g) wide table, sticky header, no page overflow on a phone', async ({ context, page }) => {
  const many = Array.from({ length: 40 }, (_, i) => `Fila ${i}`);
  const { page: p, db: db0 } = await createPageWithDb(context, `Ancha ${uniq()}`, many);
  await patchDb(context, db0, { columns: [...db0.columns, ...Array.from({ length: 8 }, (_, i): Column => ({ id: `c${i}`, name: `Col ${i}`, type: 'text', width: 200 }))] });
  await page.setViewportSize({ width: 1400, height: 800 });
  await open(page, p.id);
  const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  const textCol = await box('.bn-editor .bn-block-content');
  const scrollBox = await box('.n-table-scroll');
  expect(scrollBox.width).toBeGreaterThan(textCol.width + 200); // the table area breaks out of the 700px column (title/tabs stay on it)
  const scroll = page.locator('.n-table-scroll').first();
  expect(await scroll.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true); // scrolls sideways inside the box
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // sticky header: after scrolling the page, the header row is right under the top bar
  const th = page.locator('.n-table thead th').nth(1);
  const y0 = (await th.boundingBox())!.y;
  await page.evaluate(() => window.scrollTo(0, 600));
  await expect.poll(async () => Math.round((await th.boundingBox())!.y)).toBeGreaterThanOrEqual(43);
  await expect.poll(async () => Math.round((await th.boundingBox())!.y)).toBeLessThan(60);
  expect(y0).toBeGreaterThan(100);
  await expect(th).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(async () => Math.round((await th.boundingBox())!.y)).toBe(Math.round(y0));
  // phone: no sideways scroll of the page
  await page.setViewportSize({ width: 375, height: 800 });
  await page.reload();
  await expect(page.getByTestId('database')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true);
  // like Notion on a phone: no row-handle column, the names start where the text starts
  const [text, name] = await Promise.all([box('.bn-editor .bn-block-content[data-content-type=paragraph]'), page.locator('td.n-td-title').first().boundingBox()]);
  expect(Math.abs(name!.x - text.x)).toBeLessThanOrEqual(3);
});
