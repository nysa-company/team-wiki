import { expect, test } from '@playwright/test';
import type { Column, Database } from '../../shared/contract.ts';
import { READER_EMAIL, apiGet, apiSend, createPageWithDb, login, open, uniq } from './helpers.ts';

test.beforeEach(async ({ context }) => { await login(context); });

/** adds columns through the API; returns the db */
async function addCols(context: Parameters<typeof apiSend>[0], db: Database, cols: Column[]) {
  return apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, columns: [...db.columns, ...cols] });
}

test('db-a) two tabs editing different cells of the same row both keep their edit', async ({ context, page }) => {
  const { page: p, db: db0, rows, titleCol } = await createPageWithDb(context, `Conflicto ${uniq()}`, ['Fila']);
  const db = await addCols(context, db0, [{ id: 'cn', name: 'Notas', type: 'text' }, { id: 'cm', name: 'Monto', type: 'number' }]);
  await open(page, p.id);
  const page2 = await context.newPage();
  await open(page2, p.id);
  await expect(page.getByTestId('database').locator('[data-row]')).toHaveCount(1);
  await expect(page2.getByTestId('database').locator('[data-row]')).toHaveCount(1);

  await page.locator('[data-row]').first().getByLabel('Notas').fill('de la pestaña uno'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.cn).toBe('de la pestaña uno');
  // the second tab still holds the old row version
  await page2.locator('[data-row]').first().getByLabel('Monto').fill('1,500.5'); await page2.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.cm).toBe(1500.5);
  const cells = (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells;
  expect([cells.cn, cells.cm, cells[titleCol.id]]).toEqual(['de la pestaña uno', 1500.5, 'Fila']);
  await expect(page2.locator('.n-toast')).toHaveCount(0);
  void rows;
});

test('db-b) changing a column type converts the values instead of hiding them', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Tipos ${uniq()}`);
  const db = await addCols(context, db0, [{ id: 'ct', name: 'Etapa', type: 'text' }, { id: 'cn', name: 'Monto', type: 'number' }]);
  for (const [t, e, n] of [['Uno', 'Alfa', 1200.5], ['Dos', 'Beta', 3], ['Tres', 'alfa', 0]] as const) await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: t, ct: e, cn: n } });
  await open(page, p.id);
  const grid = page.getByTestId('database');

  // text → select: one option per distinct label (ignoring case), every row keeps its value
  await grid.getByRole('button', { name: 'Propiedad Etapa' }).click();
  await page.getByRole('button', { name: /^.{0,3}Tipo: Texto/ }).click();
  await page.locator('.n-sub', { hasText: 'Selección' }).first().click();
  await page.keyboard.press('Escape');
  await expect(grid.locator('[data-row]').nth(0).getByRole('button', { name: 'Etapa' })).toHaveText('Alfa');
  await expect(grid.locator('[data-row]').nth(2).getByRole('button', { name: 'Etapa' })).toHaveText('Alfa');
  await expect(grid.locator('[data-row]').nth(1).getByRole('button', { name: 'Etapa' })).toHaveText('Beta');

  // number → text keeps the digits
  await grid.getByRole('button', { name: 'Propiedad Monto' }).click();
  await page.getByRole('button', { name: /^.{0,3}Tipo: Número/ }).click();
  await page.locator('.n-sub', { hasText: 'Texto' }).first().click();
  await page.keyboard.press('Escape');
  await expect(grid.locator('[data-row]').nth(0).getByLabel('Monto')).toHaveValue('1200.5');

  await expect.poll(async () => {
    const d = await apiGet<Database>(context, `/api/databases/${db.id}`);
    const o = d.columns.find((c) => c.id === 'ct')!.options ?? [];
    return [o.length, d.rows.map((r) => o.find((x) => x.id === r.cells.ct)?.value), d.rows.map((r) => r.cells.cn)];
  }).toEqual([2, ['Alfa', 'Beta', 'Alfa'], ['1200.5', '3', '0']]);
});

test('db-c) a new row stays visible while a filter would hide it; checkbox filters read Marcada / Sin marcar', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Filtro ${uniq()}`);
  const db = await addCols(context, db0, [{ id: 'ck', name: 'Hecho', type: 'checkbox' }]);
  for (const [t, v] of [['Hecha', true], ['Pendiente', false]] as const) await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: t, ck: v } });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const titles = () => grid.locator('[data-row] .n-cell-title').evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));

  await grid.getByRole('button', { name: /^Filtro/ }).click();
  await page.getByRole('button', { name: '＋ Agregar filtro' }).click();
  await page.getByLabel('Columna').selectOption({ label: 'Hecho' });
  await page.getByLabel('Condición').selectOption('is');
  await expect(page.getByLabel('Valor')).toHaveValue('true');
  await page.keyboard.press('Escape');
  await expect.poll(titles).toEqual(['Hecha']);

  await grid.getByRole('button', { name: /^Filtro/ }).click();
  await page.getByLabel('Valor').selectOption('false');
  await page.keyboard.press('Escape');
  await expect.poll(titles).toEqual(['Pendiente']);

  // the new row is blank, so "Hecho = sin marcar" is true for it; use the marked filter to prove it stays
  await grid.getByRole('button', { name: /^Filtro/ }).click();
  await page.getByLabel('Valor').selectOption('true');
  await page.keyboard.press('Escape');
  await grid.getByRole('button', { name: '＋ Nuevo' }).click();
  await expect(grid.locator('[data-row] .n-cell-title').last()).toBeFocused();
  await page.keyboard.type('Recién creada'); await page.keyboard.press('Enter');
  await expect.poll(titles).toEqual(['Hecha', 'Recién creada']);
});

test('db-d) number cells: thousands commas are accepted, text is rejected and reverts', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Números ${uniq()}`);
  const db = await addCols(context, db0, [{ id: 'cm', name: 'Monto', type: 'number' }]);
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Fila', cm: 5 } });
  await open(page, p.id);
  const cell = page.locator('[data-row]').first().getByLabel('Monto');
  await cell.fill('1,250,000.50'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.cm).toBe(1250000.5);
  await cell.fill('mucho'); await page.keyboard.press('Enter');
  await expect(cell).toHaveValue('1250000.5');
  await cell.fill(''); await page.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[0].cells.cm).toBe(null);
});

test('db-e) an open row is in the URL: reload and deep links open its peek, Esc clears it', async ({ context, page }) => {
  const { page: p, rows } = await createPageWithDb(context, `Enlace ${uniq()}`, ['Primera', 'Segunda']);
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await grid.locator('[data-row]').nth(1).getByRole('button', { name: /^Abrir/ }).click({ force: true });
  await expect(page.getByTestId('peek')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`row=${rows[1].id}`));
  await page.reload();
  await expect(page.getByTestId('peek').getByLabel('Título de la fila')).toHaveValue('Segunda');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('peek')).toHaveCount(0);
  await expect(page).not.toHaveURL(/row=/);
  await page.goto(`/p/${p.id}?row=${rows[0].id}`);
  await expect(page.getByTestId('peek').getByLabel('Título de la fila')).toHaveValue('Primera');
});

test('db-f) deleting a row offers Deshacer, which brings it back with its values and body', async ({ context, page }) => {
  const { page: p, db: db0, rows, titleCol } = await createPageWithDb(context, `Deshacer ${uniq()}`, ['Uno', 'Dos', 'Tres']);
  const db = await addCols(context, db0, [{ id: 'cn', name: 'Notas', type: 'text' }]);
  await apiSend(context, 'PATCH', `/api/rows/${rows[1].id}`, { version: 1, cells: { cn: 'datos' }, icon: '📌', content: [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'cuerpo de la fila', styles: {} }], children: [] }] });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const titles = () => grid.locator('[data-row] .n-cell-title').evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));
  await expect.poll(titles).toEqual(['Uno', 'Dos', 'Tres']);
  await grid.getByRole('button', { name: 'Eliminar fila Dos' }).click({ force: true });
  await expect.poll(titles).toEqual(['Uno', 'Tres']);
  await page.getByRole('button', { name: 'Deshacer' }).click();
  await expect.poll(titles).toEqual(['Uno', 'Dos', 'Tres']);
  const back = (await apiGet<Database>(context, `/api/databases/${db.id}`)).rows[1];
  expect([back.cells[titleCol.id], back.cells.cn, back.icon, JSON.stringify(back.content)]).toEqual(['Dos', 'datos', '📌', expect.stringContaining('cuerpo de la fila')]);
});

test('db-g) a filter with no value yet shows every row; deleting the filtered option does not hide them all', async ({ context, page }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Opciones ${uniq()}`);
  const db = await addCols(context, db0, [{ id: 'ce', name: 'Estado', type: 'select', options: [{ id: 'o1', value: 'Abierto', color: 'blue' }, { id: 'o2', value: 'Cerrado', color: 'gray' }] }]);
  for (const [t, e] of [['Uno', 'o1'], ['Dos', 'o2'], ['Tres', 'o1']] as const) await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: t, ce: e } });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const titles = () => grid.locator('[data-row] .n-cell-title').evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));
  await grid.getByRole('button', { name: /^Filtro/ }).click();
  await page.getByRole('button', { name: '＋ Agregar filtro' }).click();
  await page.getByLabel('Columna').selectOption({ label: 'Estado' });
  await page.getByLabel('Condición').selectOption('is');
  await expect.poll(titles).toEqual(['Uno', 'Dos', 'Tres']);
  await page.getByLabel('Valor').selectOption({ label: 'Abierto' });
  await expect.poll(titles).toEqual(['Uno', 'Tres']);
  await page.keyboard.press('Escape');
  // delete "Abierto" from a cell's picker
  await grid.locator('[data-row]').nth(0).getByRole('button', { name: 'Estado' }).click();
  await page.getByRole('button', { name: 'Editar opción Abierto' }).click();
  await page.getByRole('button', { name: 'Eliminar opción' }).click();
  await page.keyboard.press('Escape');
  await expect.poll(titles).toEqual(['Uno', 'Dos', 'Tres']);
});

test('db-h) "Mover" skips hidden columns so the visible order really changes', async ({ context, page }) => {
  const { page: p, db: db0 } = await createPageWithDb(context, `Mover ${uniq()}`, ['Fila']);
  const db = await addCols(context, db0, [{ id: 'ca', name: 'Aaa', type: 'text' }, { id: 'cb', name: 'Bbb', type: 'text' }, { id: 'cc', name: 'Ccc', type: 'text' }]);
  const view = db.views[0];
  await apiSend(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, views: [{ ...view, hidden: ['cb'] }] });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const heads = () => grid.locator('thead .n-th-t').allInnerTexts();
  await expect.poll(heads).toEqual(['Nombre', 'Aaa', 'Ccc']);
  await grid.getByRole('button', { name: 'Propiedad Ccc' }).click();
  await page.getByText('← Mover a la izquierda').click();
  await expect.poll(heads).toEqual(['Nombre', 'Ccc', 'Aaa']);
});

test('db-i) two tabs changing different parts of the database (a filter, a new option) keep both', async ({ context, page }) => {
  const { page: p, db: db0 } = await createPageWithDb(context, `Estructura ${uniq()}`, ['Uno']);
  const db = await addCols(context, db0, [{ id: 'ce', name: 'Estado', type: 'select', options: [{ id: 'o1', value: 'Abierto', color: 'blue' }] }]);
  await open(page, p.id);
  const page2 = await context.newPage();
  await open(page2, p.id);
  const pick = (pg: typeof page) => pg.getByTestId('database').locator('[data-row]').first().getByRole('button', { name: 'Estado' });
  // tab 1 creates an option…
  await pick(page).click();
  await page.getByLabel('Buscar o crear opción').fill('Nueva'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).columns[1].options!.length).toBe(2);
  // …tab 2 (older copy) adds a filter, then a sort
  await page2.getByTestId('database').getByRole('button', { name: /^Filtro/ }).click();
  await page2.getByRole('button', { name: '＋ Agregar filtro' }).click();
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).views[0].filter?.length).toBe(1);
  await page2.keyboard.press('Escape');
  await page2.getByTestId('database').getByRole('button', { name: /^Ordenar/ }).click();
  await page2.getByRole('button', { name: '＋ Agregar orden' }).click();
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).views[0].sort?.length).toBe(1);
  const d = await apiGet<Database>(context, `/api/databases/${db.id}`);
  expect(d.columns[1].options!.map((o) => o.value)).toEqual(['Abierto', 'Nueva']);
  await expect(page2.locator('.n-toast')).toHaveCount(0);
});

test('db-j) a wide table keeps its title column in view while scrolling sideways', async ({ context, page }) => {
  const { page: p, db: db0 } = await createPageWithDb(context, `Ancha ${uniq()}`, ['Fila']);
  await addCols(context, db0, Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, name: `Columna ${i}`, type: 'text' as const })));
  await open(page, p.id);
  const scroller = page.locator('.n-table-scroll');
  await expect(page.getByTestId('database').locator('[data-row]')).toHaveCount(1);
  await scroller.evaluate((e) => { e.scrollLeft = 600; });
  const [box, title] = await Promise.all([scroller.boundingBox(), page.locator('tbody td.n-td-title').boundingBox()]);
  const padL = await scroller.evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft)); // sticky offsets start after the scroller's padding
  expect(title!.x).toBeGreaterThanOrEqual(box!.x);
  expect(title!.x).toBeLessThan(box!.x + padL + 100);
});

test('db-j2) like Notion: title, tabs and first column line up with the text; only the table reaches out to the right', async ({ context, page }) => {
  const { page: p, db: db0 } = await createPageWithDb(context, `Alineada ${uniq()}`, ['Fila']);
  await addCols(context, db0, Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, name: `Columna ${i}`, type: 'text' as const })));
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await expect(grid.locator('[data-row]')).toHaveCount(1);
  const text = (await page.locator('.bn-block-content[data-content-type=paragraph]').first().boundingBox())!;
  const [title, tabs, firstCol, scroller] = await Promise.all([grid.locator('.n-db-title').boundingBox(), grid.locator('.n-db-tabs').boundingBox(), grid.locator('th').nth(1).boundingBox(), grid.locator('.n-table-scroll').boundingBox()]);
  for (const b of [title!, tabs!, firstCol!]) expect(Math.abs(b.x - text.x)).toBeLessThanOrEqual(3);
  expect(tabs!.width).toBeLessThanOrEqual(text.width + 3);
  expect(scroller!.x + scroller!.width).toBeGreaterThan(text.x + text.width + 100);
  // the board view lines up the same way
  const db = await apiGet<Database>(context, `/api/databases/${db0.id}`);
  const sel: Column = { id: 'cs', name: 'Etapa', type: 'select', options: [{ id: 'o1', value: 'Uno', color: 'blue' }] };
  await apiSend(context, 'PATCH', `/api/databases/${db0.id}`, { version: db.version, columns: [...db.columns, sel], views: [...db.views, { id: 'vb', name: 'Tablero', type: 'board', groupBy: 'cs' }] });
  await page.reload();
  await grid.locator('.n-db-tabs').getByText('Tablero').click();
  const col = (await grid.getByTestId('board').locator('> *').first().boundingBox())!;
  expect(Math.abs(col.x - text.x)).toBeLessThanOrEqual(3);
});

test('db-k) deleting a property can be undone with its values; url cells only link to real web addresses', async ({ context, page, browser }) => {
  const { page: p, db: db0, titleCol } = await createPageWithDb(context, `Propiedad ${uniq()}`);
  const db = await addCols(context, db0, [{ id: 'cn', name: 'Notas', type: 'text' }, { id: 'cu', name: 'Sitio', type: 'url' }]);
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Fila', cn: 'valor guardado', cu: 'example.com' } });
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Mala', cu: 'javascript:alert(1)' } });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await grid.getByRole('button', { name: 'Propiedad Notas' }).click();
  await page.getByText('Eliminar propiedad').click();
  await expect(grid.getByRole('button', { name: 'Propiedad Notas' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Deshacer' }).click();
  await expect(grid.getByRole('button', { name: 'Propiedad Notas' })).toBeVisible();
  await expect(grid.locator('[data-row]').first().getByLabel('Notas')).toHaveValue('valor guardado');
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${db.id}`)).columns.map((c) => c.name)).toEqual(['Nombre', 'Notas', 'Sitio']);

  // a reader sees links only for web addresses
  const reader = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(reader, READER_EMAIL);
  const rp = await reader.newPage();
  await open(rp, p.id);
  await expect(rp.getByTestId('database').locator('[data-row]')).toHaveCount(2);
  const hrefs = await rp.locator('a.n-cell-url').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).getAttribute('href')));
  expect(hrefs).toEqual(['https://example.com']);
  await reader.close();
});

test('db-l) deleting a row right after editing it raises no error and no failed save', async ({ context, page }) => {
  const { page: p, db: db0, rows } = await createPageWithDb(context, `Borrar ${uniq()}`, ['Uno', 'Dos']);
  await addCols(context, db0, [{ id: 'cn', name: 'Notas', type: 'text' }]);
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const failed: string[] = [];
  page.on('pageerror', (e) => failed.push(e.message));
  page.on('response', (r) => { if (r.request().method() === 'PATCH' && r.status() >= 400) failed.push(r.url()); });
  await grid.locator('[data-row]').first().getByLabel('Notas').fill('a punto de borrarse');
  await grid.getByRole('button', { name: 'Eliminar fila Uno' }).click({ force: true });
  await page.waitForTimeout(2500);
  expect(failed).toEqual([]);
  await expect(page.locator('.n-status')).not.toHaveText('Error');
  void rows;
});
