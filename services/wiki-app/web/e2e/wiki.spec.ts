import { expect, test } from '@playwright/test';
import type { Block, Database, Page as WikiPage } from '../../shared/contract.ts';
import { READER_EMAIL, apiGet, apiSend, createPage, createPageWithDb, editorBox, emptyPara, login, open, para, saved, uniq } from './helpers.ts';

test.beforeEach(async ({ context }) => { await login(context); });

test('a) editing a paragraph autosaves and survives a reload', async ({ page, context }) => {
  const p = await createPage(context, `Edición ${uniq()}`);
  await open(page, p.id);
  const word = `palabra${uniq()}`;
  await editorBox(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(` ${word}`);
  await saved(page);
  await page.reload();
  await expect(page.locator('.bn-editor')).toContainText(word);
});

test('b) a stale save shows the conflict toast and never overwrites the other version', async ({ browser, context }) => {
  const p = await createPage(context, `Conflicto ${uniq()}`);
  const a = await context.newPage();
  const ctxB = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxB);
  const b = await ctxB.newPage();
  await open(a, p.id); await open(b, p.id);
  const textA = `textoA${uniq()}`, textB = `textoB${uniq()}`;
  await editorBox(a).getByText('Texto inicial').click(); await a.keyboard.press('End'); await a.keyboard.type(` ${textA}`);
  await saved(a);
  await editorBox(b).getByText('Texto inicial').click(); await b.keyboard.press('End'); await b.keyboard.type(` ${textB}`);
  const toast = b.getByRole('alert');
  await expect(toast).toContainText('Alguien más editó esta página. Recarga para ver su versión.');
  await expect(toast.getByRole('button', { name: 'Recargar' })).toBeVisible();
  await expect(b.locator('.bn-editor')).toContainText(textB); // local content stays visible
  await a.reload();
  await expect(a.locator('.bn-editor')).toContainText(textA);
  await expect(a.locator('.bn-editor')).not.toContainText(textB);
  await ctxB.close();
});

test('b2) a save that clashes with another writer on a different block merges instead of dropping the edit', async ({ browser, context, page }) => {
  // blocks shaped like the API/wiki-mcp writes them: no ids, no empty children/props/styles
  const apiPara = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] }) as unknown as ReturnType<typeof para>;
  const p = await createPage(context, `Fusión ${uniq()}`, [apiPara('Primer bloque'), apiPara('Segundo bloque'), apiPara('Tercer bloque')]);
  await open(page, p.id);
  const mine = `mio${uniq()}`, theirs = `suyo${uniq()}`, appended = `agregado${uniq()}`;
  // the other writer (a second person; same path the wiki-mcp connector uses) edits block 3 and appends a block
  const ctxB = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxB);
  const cur = await apiGet<WikiPage>(ctxB, `/api/pages/${p.id}`);
  const withIds = cur.content.map((b, i) => (i === 2 ? { ...b, content: [{ type: 'text', text: theirs }] } : b));
  await apiSend<WikiPage>(ctxB, 'PATCH', `/api/pages/${p.id}`, { version: cur.version, content: [...withIds, apiPara(appended)] });
  // meanwhile I edit block 1 in the open (now stale) editor
  await editorBox(page).getByText('Primer bloque').click();
  await page.keyboard.press('End');
  await page.keyboard.type(` ${mine}`);
  await expect(page.locator('.bn-editor')).toContainText(theirs);
  await expect(page.locator('.bn-editor')).toContainText(appended);
  await expect(page.locator('.bn-editor')).toContainText(mine);
  await saved(page);
  await expect(page.getByRole('alert')).not.toContainText('Alguien más editó esta página');
  const after = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  const text = JSON.stringify(after.content);
  for (const t of [mine, theirs, appended, 'Segundo bloque']) expect(text).toContain(t);
  await ctxB.close();
});

test('c) database: select column, two rows, board drag persists', async ({ page, context }) => {
  const p = await createPage(context, `Base ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await page.keyboard.type('/tabla');
  await page.getByText('Base de datos: tabla', { exact: true }).click();
  const db = page.getByTestId('database');
  await expect(db).toBeVisible();

  await db.getByRole('button', { name: 'Agregar propiedad' }).click();
  await page.getByRole('button', { name: 'Selección', exact: true }).click();
  await page.getByLabel('Nombre de la propiedad').fill('Estado');
  await page.keyboard.press('Escape');

  for (const t of ['Fila 1', 'Fila 2']) {
    await db.getByRole('button', { name: '＋ Nuevo' }).click();
    await expect(db.locator('.n-cell-title').last()).toBeFocused();
    await page.keyboard.type(t);
    await page.keyboard.press('Enter');
  }
  const pick = async (row: number, value: string) => {
    await db.locator('[data-row]').nth(row).getByRole('button', { name: 'Estado' }).click();
    await page.getByLabel('Buscar o crear opción').fill(value);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
  };
  await pick(0, 'Pendiente'); await pick(1, 'Hecho');

  await db.getByRole('button', { name: 'Agregar vista' }).click();
  await page.getByRole('button', { name: /Tablero/ }).click();
  const board = db.getByTestId('board');
  const colOf = (name: string) => board.getByRole('region', { name });
  await expect(colOf('Pendiente').getByText('Fila 1')).toBeVisible();

  const card = board.locator('[data-card]', { hasText: 'Fila 1' });
  const from = (await card.boundingBox())!, to = (await colOf('Hecho').boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + 10); await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 30, { steps: 5 });
  await page.mouse.move(to.x + 100, to.y + 70, { steps: 15 });
  await page.mouse.up();
  await expect(colOf('Hecho').getByText('Fila 1')).toBeVisible();

  const dbId = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.find((b) => b.type === 'database')!.props as { databaseId: string };
  await expect.poll(async () => {
    const d = await apiGet<Database>(context, `/api/databases/${dbId.databaseId}`);
    const col = d.columns.find((c) => c.name === 'Estado');
    const row = d.rows.find((r) => r.cells[d.columns.find((c) => c.type === 'title')!.id] === 'Fila 1');
    return col && row ? col.options?.find((o) => o.id === row.cells[col.id])?.value : JSON.stringify({ cols: d.columns.map((c) => c.name), rows: d.rows.map((r) => r.cells) });
  }).toBe('Hecho');

  await page.reload();
  await page.getByRole('tab', { name: /Tablero/ }).click();
  await expect(page.getByTestId('board').getByRole('region', { name: 'Hecho' }).getByText('Fila 1')).toBeVisible();
});

test('d) row peek: edit title and body, persisted', async ({ page, context }) => {
  const { page: p } = await createPageWithDb(context, `Peek ${uniq()}`, ['Fila original']);
  await open(page, p.id);
  const db = page.getByTestId('database');
  await db.locator('[data-row]').first().hover();
  await db.getByRole('button', { name: /Abrir Fila original/ }).click();
  const peek = page.getByTestId('peek');
  await expect(peek).toBeVisible();
  const title = `Editada ${uniq()}`, body = `cuerpo${uniq()}`;
  await peek.getByLabel('Título de la fila').fill(title);
  await peek.locator('.bn-editor[contenteditable]').click();
  await page.keyboard.type(body);
  await page.waitForTimeout(1500); // 500 ms row debounce + request
  await peek.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await page.reload();
  const row = page.getByTestId('database').locator('[data-row]').first();
  await expect(row.getByLabel('Nombre')).toHaveValue(title);
  await row.hover();
  await page.getByTestId('database').getByRole('button', { name: /Abrir/ }).click();
  await expect(page.getByTestId('peek').locator('.bn-editor')).toContainText(body);
});

test('e) slash menu inserts a callout', async ({ page, context }) => {
  const p = await createPage(context, `Slash ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await page.keyboard.type('/Recuadro');
  await page.keyboard.press('Enter');
  await expect(page.locator('.n-callout')).toBeVisible();
  await page.keyboard.type('dentro del recuadro');
  await expect(page.locator('.n-callout')).toContainText('dentro del recuadro');
});

test('f) search modal finds a page by a word without accents', async ({ page, context }) => {
  const token = `zq${uniq()}`;
  const p = await createPage(context, `Política ${token}`);
  await page.goto('/');
  await expect(page.getByRole('complementary', { name: 'Barra lateral' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByLabel('Buscar en la wiki');
  await expect(input).toBeVisible();
  await input.fill(`politica ${token}`);
  const hit = page.getByRole('option', { name: new RegExp(token) });
  await expect(hit).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/p/${p.id}$`));
});

test('g) mobile 375×812: sidebar behind ☰, no horizontal scroll', async ({ browser, context }) => {
  const { page: p, db } = await createPageWithDb(context, `Móvil ${uniq()}`, ['Uno', 'Dos']);
  const titleCol = db.columns.find((c) => c.type === 'title')!; void titleCol;
  const col = { id: uniq(), name: 'Estado', type: 'select' as const, options: ['A', 'B', 'C', 'D'].map((v) => ({ id: uniq(), value: v, color: 'blue' as const })) };
  await apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, columns: [...db.columns, col], views: [{ id: uniq(), name: 'Tablero', type: 'board', groupBy: col.id }, ...db.views] });
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctx);
  const m = await ctx.newPage();
  await open(m, p.id);
  const side = m.getByRole('complementary', { name: 'Barra lateral' });
  await expect(side).not.toBeInViewport();
  await m.getByRole('button', { name: 'Abrir menú' }).click();
  await expect(side).toBeInViewport();
  await m.getByRole('button', { name: 'Cerrar menú' }).click();
  await expect(side).not.toBeInViewport();
  await expect(m.getByTestId('board')).toBeVisible();
  const overflow = () => m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  const plain = await createPage(context, `Móvil texto ${uniq()}`, [para('Un párrafo largo '.repeat(30))]);
  await open(m, plain.id);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await ctx.close();
});

test('h) a read-only user sees no editing affordances', async ({ browser, context }) => {
  test.skip(!READER_EMAIL, 'E2E_READER_EMAIL not set');
  const p = await createPage(context, `Lectura ${uniq()}`, [para('Contenido de solo lectura')]);
  const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctx, READER_EMAIL);
  const r = await ctx.newPage();
  await open(r, p.id);
  await expect(r.locator('.bn-editor')).toHaveAttribute('contenteditable', 'false');
  await expect(r.getByLabel('Título de la página')).toHaveCount(0);
  await expect(r.getByRole('heading', { level: 1 })).toContainText('Lectura');
  await expect(r.getByRole('button', { name: 'Nueva página' })).toHaveCount(0);
  await expect(r.getByText('Agregar ícono')).toHaveCount(0);
  await expect(r.getByRole('button', { name: 'Agregar subpágina', exact: false })).toHaveCount(0);
  await r.locator('.bn-editor').click();
  await r.keyboard.type('intento de escritura');
  await expect(r.locator('.bn-editor')).not.toContainText('intento de escritura');
  await expect(r.locator('.bn-side-menu')).toHaveCount(0);
  await ctx.close();
});

test('i) page properties: only valued ones show; editors add the rest from the hover row', async ({ page, context }) => {
  const p = await createPage(context, `Props ${uniq()}`);
  await open(page, p.id);
  await expect(page.locator('.n-prop')).toHaveCount(0);
  await page.locator('.n-props').hover();
  await page.getByRole('button', { name: /Agregar una propiedad/ }).click();
  await page.getByRole('button', { name: 'Dueño' }).click();
  await expect(page.locator('.n-prop')).toHaveCount(1);
  await page.getByLabel('Dueño').fill('Ana Prueba');
  await saved(page);
  await page.reload();
  await expect(page.locator('.n-prop')).toHaveCount(1);
  await expect(page.getByLabel('Dueño')).toHaveValue('Ana Prueba');
  await expect(page.getByText('Vacío')).toHaveCount(0);
});

test('j) dates read like "20 nov 2025", empty date cells stay blank', async ({ page, context }) => {
  const p = await createPage(context, `Fechas ${uniq()}`);
  await apiSend(context, 'PATCH', `/api/pages/${p.id}`, { version: p.version, props: { Revisado: '2025-11-20' } });
  const { page: host, db, titleCol } = await createPageWithDb(context, `Fechas db ${uniq()}`);
  const dcol = { id: uniq(), name: 'Entrega', type: 'date' as const };
  const d2 = await apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, columns: [...db.columns, dcol] });
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Con fecha', [dcol.id]: '2025-11-20' } });
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Sin fecha' } });
  void d2;
  await open(page, p.id);
  await expect(page.locator('.n-prop')).toContainText('20 nov 2025');
  await page.goto(`/p/${host.id}`);
  const rows = page.getByTestId('database').locator('[data-row]');
  await expect(rows.nth(0)).toContainText('20 nov 2025');
  await expect(rows.nth(1).locator('.n-date-btn')).toHaveText('');
  await rows.nth(1).locator('.n-date-btn').click();
  await page.getByLabel('Entrega (fecha)').fill('2025-12-05');
  await page.keyboard.press('Enter');
  await expect(rows.nth(1)).toContainText('5 dic 2025');
});

test('k) read-only: databases render as static text with no add/edit controls', async ({ browser, context }) => {
  test.skip(!READER_EMAIL, 'E2E_READER_EMAIL not set');
  const { page: host, db, titleCol } = await createPageWithDb(context, `Solo lectura db ${uniq()}`, ['Fila fija']);
  const cols = [
    { id: uniq(), name: 'Hecho', type: 'checkbox' as const }, { id: uniq(), name: 'Entrega', type: 'date' as const },
    { id: uniq(), name: 'Tipo', type: 'select' as const, options: [{ id: 'o1', value: 'Alta', color: 'red' as const }] },
  ];
  await apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, title: 'Tabla fija', columns: [...db.columns, ...cols] });
  await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: 'Otra fila', [cols[0].id]: true, [cols[1].id]: '2025-11-20', [cols[2].id]: 'o1' } });
  const ctx = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctx, READER_EMAIL);
  const r = await ctx.newPage();
  await open(r, host.id);
  const dbEl = r.getByTestId('database');
  await expect(dbEl).toContainText('20 nov 2025');
  await expect(dbEl).toContainText('Alta');
  await expect(r.locator('.n-content input, .n-content textarea, .n-content select')).toHaveCount(0);
  await expect(r.getByRole('button', { name: '＋ Nuevo' })).toHaveCount(0);
  await expect(r.getByRole('button', { name: 'Agregar propiedad' })).toHaveCount(0);
  await expect(dbEl.locator('.n-handle')).toHaveCount(0);
  await ctx.close();
});

test('l) history: edit twice, restore the first version, the old text is back', async ({ page, context }) => {
  // needs a server started with VERSION_SNAPSHOT_MS=0 (one snapshot per save); grouping is covered by the server tests
  test.skip(process.env.E2E_SNAPSHOT_EVERY_SAVE !== '1', 'server groups autosaves into one snapshot per 10 min');
  const original = `original${uniq()}`;
  const p = await createPage(context, `Historial ${uniq()}`, [para(original)]);
  await open(page, p.id);
  const a = `ediA${uniq()}`, b = `ediB${uniq()}`;
  await editorBox(page).click(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type(` ${a}`);
  await saved(page);
  await page.keyboard.type(` ${b}`);
  await expect(page.locator('.n-status')).toHaveText('Guardando…');
  await saved(page);
  await page.getByRole('button', { name: 'Más acciones de la página' }).click();
  await page.getByRole('button', { name: 'Historial de versiones' }).click();
  const panel = page.getByTestId('history');
  await expect(panel.locator('[data-n]').first()).toBeVisible();
  await panel.locator('[data-n="2"]').click(); // the state the page had when the test created it
  await expect(page.getByTestId('history-preview')).toContainText(original);
  await expect(page.getByTestId('history-preview')).not.toContainText(a);
  await panel.getByRole('button', { name: 'Restaurar esta versión' }).click();
  await expect(panel).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.bn-editor')).toContainText(original);
  await expect(page.locator('.bn-editor')).not.toContainText(a);
  await expect(page.locator('.bn-editor')).not.toContainText(b);
});

test('m) trash: a deleted page leaves the sidebar and comes back with its child', async ({ page, context }) => {
  const parent = await createPage(context, `Papelera ${uniq()}`);
  const child = await apiSend<WikiPage>(context, 'POST', '/api/pages', { parentId: parent.id, title: `Hija ${uniq()}` });
  await open(page, parent.id);
  const row = page.locator('.n-tree-row', { hasText: parent.title });
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: /Más acciones de/ }).click();
  await page.getByRole('button', { name: 'Mover a la papelera' }).click();
  await expect(page.locator('.n-tree-row', { hasText: parent.title })).toHaveCount(0);
  await page.getByRole('button', { name: 'Papelera', exact: true }).click();
  await page.getByLabel('Buscar en la papelera').fill(parent.title);
  await expect(page.getByText(child.title)).toHaveCount(0); // only the page the user deleted is listed
  await page.getByRole('button', { name: `Restaurar ${parent.title}` }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.n-tree-row', { hasText: parent.title })).toBeVisible();
  await page.getByRole('button', { name: `Expandir ${parent.title}` }).click();
  await expect(page.getByRole('link', { name: child.title })).toBeVisible();
});

async function adminCapable(ctx: import('@playwright/test').BrowserContext) {
  const me = await apiGet<{ isAdmin?: boolean }>(ctx, '/api/me');
  return !!me.isAdmin;
}

test('n) restricted page: a plain reader gets 404, it is not in the tree or search; the allowed person sees it', async ({ browser, context, page }) => {
  test.skip(!(await adminCapable(context)), 'server without admin/access support (needs ADMIN_EMAILS=dev@example.com)');
  const token = `res${uniq()}`;
  const p = await createPage(context, `Secreta ${token}`);
  const child = await apiSend<WikiPage>(context, 'POST', '/api/pages', { parentId: p.id, title: `Dentro ${token}` });
  // UI: admin restricts it through the Compartir popover
  await open(page, p.id);
  await page.getByRole('button', { name: 'Compartir' }).click();
  await page.getByLabel('Acceso de Todos en Acme').selectOption('none');
  await expect(page.getByLabel('Acceso de Todos en Acme')).toHaveValue('none');
  await expect(page.getByLabel('Acceso de Editores')).toBeVisible();
  await expect(page.locator('.n-tree-row', { hasText: p.title }).getByRole('img', { name: 'Página restringida' })).toBeVisible();
  const other = `lector${uniq()}@example.com`;
  await page.getByLabel('Correo para dar acceso').fill(other);
  await page.getByRole('button', { name: 'Invitar', exact: true }).click();
  await expect(page.getByTestId('share').getByText(other)).toBeVisible();
  await page.keyboard.press('Escape');

  const ctxR = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxR, `intruso${uniq()}@example.com`);
  const r = await ctxR.newPage();
  await r.goto(`/p/${p.id}`);
  await expect(r.getByTestId('not-found')).toContainText('No encontramos esta página');
  await r.goto(`/p/${child.id}`);
  await expect(r.getByTestId('not-found')).toBeVisible();
  await expect(r.locator('.n-tree-row', { hasText: token })).toHaveCount(0);
  expect(JSON.stringify(await apiGet(ctxR, `/api/search?q=${token}`))).not.toContain(token);
  await ctxR.close();

  const ctxA = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxA, other);
  const a = await ctxA.newPage();
  await a.goto(`/p/${p.id}`);
  await expect(a.getByLabel('Título de la página')).toHaveCount(0); // a listed reader can read, not edit
  await expect(a.getByRole('heading', { level: 1 })).toContainText('Secreta');
  await ctxA.close();
});

test('o) an admin adds an editor in Configuración y miembros and that person can then edit', async ({ browser, context, page }) => {
  test.skip(!(await adminCapable(context)), 'server without admin/access support (needs ADMIN_EMAILS=dev@example.com)');
  const who = `nuevo${uniq()}@example.com`;
  const p = await createPage(context, `Para editor ${uniq()}`);
  const ctxU = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxU, who);
  const u = await ctxU.newPage();
  await u.goto(`/p/${p.id}`);
  await expect(u.getByLabel('Título de la página')).toHaveCount(0); // reader first

  await page.goto('/');
  await page.getByRole('button', { name: 'Configuración y miembros' }).click();
  const dlg = page.getByTestId('settings');
  await expect(dlg).toContainText('Cualquier persona con cuenta @example.com puede leer.');
  await dlg.getByLabel('Correo de la persona').fill(who);
  await dlg.getByRole('button', { name: 'Agregar persona' }).click();
  await expect(dlg.getByTestId('members').locator(`[data-email="${who}"]`)).toBeVisible();

  await u.reload();
  await expect(u.getByLabel('Título de la página')).toBeVisible();
  await expect(u.locator('.bn-editor')).toHaveAttribute('contenteditable', 'true');

  await dlg.getByRole('button', { name: `Quitar a ${who}` }).click();
  await expect(dlg.getByTestId('members').locator(`[data-email="${who}"]`)).toHaveCount(0);
  await ctxU.close();
});

test('p) sidebar drag: drop in the middle of a row nests the page, drop on the edge reorders', async ({ context, page }) => {
  const a = await createPage(context, `Arrastrar A ${uniq()}`);
  const b = await createPage(context, `Arrastrar B ${uniq()}`);
  await page.goto('/');
  const rowA = page.locator(`[data-page="${a.id}"]`);
  const rowB = page.locator(`[data-page="${b.id}"]`);
  await expect(rowA).toBeVisible();
  await rowB.dragTo(rowA, { targetPosition: { x: 60, y: (await rowA.boundingBox())!.height / 2 } });
  await expect.poll(async () => (await apiGet<WikiPage>(context, `/api/pages/${b.id}`)).parentId).toBe(a.id);
  // drop B on the top edge of A → back to root, before A
  await page.reload();
  await expect(page.locator(`[data-page="${a.id}"]`)).toBeVisible(); // the tree must be loaded before checking whether A is collapsed
  const exp = page.getByRole('button', { name: `Expandir ${a.title}`, exact: true });
  if (await exp.count()) await exp.click();
  await page.locator(`[data-page="${b.id}"]`).dragTo(page.locator(`[data-page="${a.id}"]`), { targetPosition: { x: 60, y: 2 } });
  await expect.poll(async () => (await apiGet<WikiPage>(context, `/api/pages/${b.id}`)).parentId).toBe(null);
});

test('q) failed save shows an error, retries and never drops the edit', async ({ context, page }) => {
  const p = await createPage(context, `Offline ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await page.route('**/api/pages/*', (r) => (r.request().method() === 'PATCH' ? r.abort() : r.continue()));
  await editorBox(page).click();
  await page.keyboard.type('no se pierde');
  await expect(page.locator('.n-status')).toContainText(/error|No se pudo/i, { timeout: 8000 });
  await page.unroute('**/api/pages/*');
  await expect(page.locator('.n-status')).toHaveText('Guardado', { timeout: 10000 });
  const saved1 = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  expect(JSON.stringify(saved1.content)).toContain('no se pierde');
});

test('r) select options: rename, recolor and delete', async ({ context, page }) => {
  const { page: p, db: dbo } = await createPageWithDb(context, `Opciones ${uniq()}`, ['Fila']);
  const db0 = dbo.id;
  await open(page, p.id);
  const db = page.getByTestId('database');
  await db.getByRole('button', { name: 'Agregar propiedad' }).click();
  await page.getByRole('button', { name: 'Selección', exact: true }).click();
  await page.getByLabel('Nombre de la propiedad').fill('Estado');
  await page.keyboard.press('Escape');
  const row = db.locator('[data-row]').first();
  await row.getByRole('button', { name: 'Estado' }).click();
  await page.getByLabel('Buscar o crear opción').fill('Uno');
  await page.keyboard.press('Enter');
  if (!(await page.getByLabel('Buscar o crear opción').count())) await row.getByRole('button', { name: 'Estado' }).click();
  await page.getByRole('button', { name: 'Editar opción Uno' }).click();
  await page.getByLabel('Nombre de la opción').fill('Dos');
  await page.getByLabel('Nombre de la opción').press('Enter');
  await page.getByRole('button', { name: 'Color red' }).click();
  await expect(page.getByRole('button', { name: 'Editar opción Dos' })).toBeVisible();
  await page.getByRole('button', { name: 'Eliminar opción' }).click();
  await expect(page.getByRole('button', { name: 'Editar opción Dos' })).toHaveCount(0);
  await expect.poll(async () => {
    const d = await apiGet<{ columns: { name: string; options?: unknown[] }[] }>(context, `/api/databases/${db0}`);
    return d.columns.find((c) => c.name === 'Estado')?.options?.length;
  }).toBe(0);
});

test('s) editing: marks, markdown shortcuts, paste html/markdown, tab indent, undo/redo, Cmd+K on selection = link', async ({ context, page }) => {
  const p = await createPage(context, `Edición ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  const ed = page.locator('.bn-editor');
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await editorBox(page).click();
  await page.keyboard.type('negrita');
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press(`${mod}+b`);
  await expect(ed.locator('strong')).toHaveCount(1);
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByLabel('Buscar en la wiki')).toHaveCount(0); // link editor, not search
  await page.keyboard.press('Escape');
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  for (const [typed, sel] of [['## ', 'heading'], ['- ', 'bulletListItem'], ['1. ', 'numberedListItem'], ['[] ', 'checkListItem'], ['> ', 'quote'], ['``` ', 'codeBlock']] as const) {
    await page.keyboard.type(typed + 'x');
    await expect(ed.locator(`[data-content-type="${sel}"]`).first()).toBeVisible();
    await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  }
  const paste = (t: Record<string, string>) => page.evaluate((d) => { const dt = new DataTransfer(); for (const [k, v] of Object.entries(d)) dt.setData(k, v); document.querySelector('.bn-editor[contenteditable=true]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }, t);
  await paste({ 'text/html': '<h2>Pegado</h2><p>con <strong>negrita</strong> y <a href="https://ejemplo.com">enlace</a></p>', 'text/plain': 'Pegado' });
  await expect(ed.locator('a[href="https://ejemplo.com"]')).toHaveCount(1);
  await paste({ 'text/plain': '# Md\n\n- uno\n- dos' });
  await expect(ed.getByText('dos', { exact: true })).toBeVisible();
  await page.keyboard.type('- a'); await page.keyboard.press('Enter'); await page.keyboard.type('b'); await page.keyboard.press('Tab');
  await expect(ed.locator('.bn-block-group .bn-block-group').last()).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await saved(page);
  await page.keyboard.type('zzz'); await page.keyboard.press(`${mod}+z`);
  await expect(ed).not.toContainText('zzz');
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(ed).toContainText('zzz');
});

test('t) page: rename, icon set/remove, breadcrumbs, back/forward, deep link', async ({ context, page }) => {
  const root = await createPage(context, `Raíz ${uniq()}`);
  const child = await apiSend<WikiPage>(context, 'POST', '/api/pages', { parentId: root.id, title: `Hija ${uniq()}` });
  await open(page, child.id);
  // rename → sidebar + breadcrumb + reload
  const nt = `Renombrada ${uniq()}`;
  await page.getByLabel('Título de la página').fill(nt);
  await saved(page);
  await expect(page.locator('.n-crumbs .n-crumb.cur')).toContainText(nt);
  await expect(page.locator(`[data-page="${child.id}"]`)).toContainText(nt);
  await page.reload();
  await expect(page.getByLabel('Título de la página')).toHaveValue(nt);
  // icon set + remove
  await page.locator('.n-head').hover();
  await page.getByRole('button', { name: /Agregar ícono/ }).click();
  await page.locator('.n-emoji-cell').first().click();
  await expect(page.getByRole('button', { name: 'Cambiar ícono' })).toBeVisible();
  await saved(page);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Cambiar ícono' })).toBeVisible();
  await page.getByRole('button', { name: 'Cambiar ícono' }).click();
  await page.getByRole('button', { name: 'Quitar', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cambiar ícono' })).toHaveCount(0);
  await saved(page);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Cambiar ícono' })).toHaveCount(0);
  // breadcrumbs navigate; back/forward
  await page.locator('.n-crumbs a.n-crumb').first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${root.id}$`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/p/${child.id}$`));
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/p/${root.id}$`));
  await page.goto(`/p/${child.id}`);
  await expect(page.getByLabel('Título de la página')).toHaveValue(nt);
});

test('u) database table: columns (add/rename/type/hide/delete), sort, filter, delete row, open row', async ({ context, page }) => {
  const { page: p, db: { id: dbId } } = await createPageWithDb(context, `Tabla ${uniq()}`, ['Beta', 'Alfa', 'Gamma']);
  await open(page, p.id);
  const db = page.getByTestId('database');
  const titles = () => db.locator('[data-row] .n-cell-title').evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));
  await expect.poll(titles).toEqual(['Beta', 'Alfa', 'Gamma']);

  // add text column, rename, change type to select
  await db.getByRole('button', { name: 'Agregar propiedad' }).click();
  await page.getByRole('button', { name: 'Texto', exact: true }).click();
  await page.getByLabel('Nombre de la propiedad').fill('Nota');
  await page.keyboard.press('Enter');
  await db.getByRole('button', { name: 'Propiedad Nota' }).click();
  await page.getByLabel('Nombre de la propiedad').fill('Etiqueta');
  await page.getByRole('button', { name: /^.{0,3}Tipo: Texto/ }).click();
  await page.locator('.n-sub', { hasText: 'Selección' }).first().click();
  await page.keyboard.press('Escape');
  await expect(db.getByRole('button', { name: 'Propiedad Etiqueta' })).toBeVisible();
  const pick = async (row: number, value: string) => {
    await db.locator('[data-row]').nth(row).getByRole('button', { name: 'Etiqueta' }).click();
    await page.getByLabel('Buscar o crear opción').fill(value);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
  };
  await pick(0, 'X'); await pick(1, 'Y');

  // sort asc / desc from the column menu
  await db.getByRole('button', { name: 'Propiedad Nombre' }).click();
  await page.getByText('Ordenar ascendente').click();
  await expect.poll(titles).toEqual(['Alfa', 'Beta', 'Gamma']);
  await db.getByRole('button', { name: 'Propiedad Nombre' }).click();
  await page.getByText('Ordenar descendente').click();
  await expect.poll(titles).toEqual(['Gamma', 'Beta', 'Alfa']);
  await db.getByRole('button', { name: /^Ordenar/ }).click();
  await page.getByRole('button', { name: 'Quitar orden' }).click();
  await page.keyboard.press('Escape');

  // filter: text contains, then select is
  await db.getByRole('button', { name: /^Filtro/ }).click();
  await page.getByRole('button', { name: /Agregar filtro/ }).click();
  await page.getByLabel('Valor').fill('alf');
  await expect.poll(titles).toEqual(['Alfa']);
  await page.getByLabel('Columna').selectOption({ label: 'Etiqueta' });
  await page.getByLabel('Condición').selectOption({ label: 'es' });
  await page.getByLabel('Valor').selectOption({ label: 'X' });
  await expect.poll(titles).toEqual(['Beta']);
  await page.getByRole('button', { name: 'Quitar filtro' }).click();
  await page.keyboard.press('Escape');
  await expect.poll(titles).toHaveLength(3);

  // hide / show property
  await db.getByRole('button', { name: 'Propiedades' }).click();
  await page.getByRole('checkbox', { name: /Etiqueta/ }).uncheck();
  await expect(db.getByRole('button', { name: 'Propiedad Etiqueta' })).toHaveCount(0);
  await page.getByRole('checkbox', { name: /Etiqueta/ }).check();
  await expect(db.getByRole('button', { name: 'Propiedad Etiqueta' })).toBeVisible();
  await page.keyboard.press('Escape');

  // open row (peek) and close it
  await db.getByRole('button', { name: 'Abrir Alfa' }).click();
  await expect(page.getByTestId('peek')).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await expect(page.getByTestId('peek')).toHaveCount(0);

  // delete row, delete column
  await db.getByRole('button', { name: 'Eliminar fila Gamma' }).click();
  await expect.poll(titles).toHaveLength(2);
  await db.getByRole('button', { name: 'Propiedad Etiqueta' }).click();
  await page.getByRole('button', { name: 'Eliminar propiedad' }).click();
  await expect(db.getByRole('button', { name: 'Propiedad Etiqueta' })).toHaveCount(0);
  await expect.poll(async () => (await apiGet<Database>(context, `/api/databases/${dbId}`)).columns.map((c) => c.name)).not.toContain('Etiqueta');
  await page.reload();
  await expect(page.getByTestId('database').locator('[data-row]')).toHaveCount(2);
  await expect(page.getByTestId('database').getByRole('button', { name: 'Propiedad Etiqueta' })).toHaveCount(0);
});

test('v) board: create view, add card in a group, drag between and within groups, group by another select', async ({ context, page }) => {
  const { page: p, db: dbo } = await createPageWithDb(context, `Tablero ${uniq()}`, ['Uno', 'Dos', 'Tres']);
  await open(page, p.id);
  const db = page.getByTestId('database');
  for (const name of ['Estado', 'Área']) {
    await db.getByRole('button', { name: 'Agregar propiedad' }).click();
    await page.getByRole('button', { name: 'Selección', exact: true }).click();
    await page.getByLabel('Nombre de la propiedad').fill(name);
    await page.keyboard.press('Escape');
  }
  const pick = async (row: number, col: string, value: string) => {
    await db.locator('[data-row]').nth(row).getByRole('button', { name: col, exact: true }).click();
    await page.getByLabel('Buscar o crear opción').fill(value);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
  };
  await pick(0, 'Estado', 'A'); await pick(1, 'Estado', 'A'); await pick(2, 'Estado', 'B');
  await pick(0, 'Área', 'Z'); await pick(1, 'Área', 'W'); await pick(2, 'Área', 'Z');
  await db.getByRole('button', { name: 'Agregar vista' }).click();
  await page.getByRole('button', { name: /Tablero/ }).click();
  const board = db.getByTestId('board');
  const col = (n: string) => board.getByRole('region', { name: n });
  await expect(col('A').locator('[data-card]')).toHaveCount(2);

  // add card in group B
  await col('B').getByRole('button', { name: /Nuevo/ }).click();
  await expect(page.getByTestId('peek')).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await expect(page.getByTestId('peek')).toHaveCount(0);
  await expect(col('B').locator('[data-card]')).toHaveCount(2);

  // drag within group A: Uno below Dos
  const drag = async (from: string, to: import('@playwright/test').Locator, below: boolean) => {
    await board.locator('[data-card]', { hasText: from }).scrollIntoViewIfNeeded();
    const f = (await board.locator('[data-card]', { hasText: from }).boundingBox())!, t = (await to.boundingBox())!;
    await page.mouse.move(f.x + 20, f.y + 10); await page.mouse.down();
    await page.mouse.move(f.x + 30, f.y + 25, { steps: 5 });
    await page.mouse.move(t.x + 40, t.y + (below ? t.height - 4 : 4), { steps: 15 });
    await page.mouse.up();
  };
  await drag('Uno', board.locator('[data-card]', { hasText: 'Dos' }), true);
  await expect.poll(() => col('A').locator('.n-card-title').allInnerTexts()).toEqual(['Dos', 'Uno']);
  // between groups: Tres → A
  await drag('Tres', col('A').locator('[data-card]').first(), false);
  await expect(col('A').locator('[data-card]')).toHaveCount(3);

  await expect(page.locator('.n-card-overlay')).toHaveCount(0);
  // group by Área
  await expect(async () => {
    if (!(await page.getByLabel('Agrupar por').count())) await db.getByRole('button', { name: 'Propiedades' }).click();
    await expect(page.getByLabel('Agrupar por')).toBeVisible({ timeout: 1000 });
  }).toPass();
  await page.getByLabel('Agrupar por').selectOption({ label: 'Área' });
  await page.keyboard.press('Escape');
  await expect(col('Z')).toBeVisible();
  await expect(col('W')).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: /Tablero/ }).click();
  await expect(page.getByTestId('board').getByRole('region', { name: 'W' })).toBeVisible();
  void dbo;
});

test('w) toggle opens/closes; callout emoji change persists', async ({ context, page }) => {
  const tg = { type: 'toggleListItem', props: {}, content: [{ type: 'text', text: 'Plegable', styles: {} }], children: [para('Oculto dentro')] } as unknown as Block;
  const co = { type: 'callout', props: { emoji: '💡', color: 'default' }, content: [{ type: 'text', text: 'Aviso', styles: {} }], children: [] } as unknown as Block;
  const p = await createPage(context, `Toggle ${uniq()}`, [tg, co]);
  await open(page, p.id);
  const inner = page.locator('.bn-editor').getByText('Oculto dentro');
  const btn = page.locator('.bn-toggle-button').first();
  const visible = async () => await inner.isVisible();
  const before = await visible();
  await btn.click();
  await expect.poll(visible).toBe(!before);
  await btn.click();
  await expect.poll(visible).toBe(before);
  await btn.click();
  await expect.poll(visible).toBe(!before);
  await page.reload();
  await expect.poll(visible, { message: 'toggle state after reload (BlockNote keeps it only in the DOM)' }).toBe(!before);

  await page.getByRole('button', { name: 'Cambiar ícono del recuadro' }).click();
  await page.getByLabel('Buscar emoji').fill('fuego');
  await page.locator('.n-emoji-cell').first().click();
  const chosen = (await page.getByRole('button', { name: 'Cambiar ícono del recuadro' }).innerText()).trim();
  expect(chosen).not.toBe('💡');
  await saved(page);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Cambiar ícono del recuadro' })).toHaveText(chosen);
});

test('x) image: paste from clipboard, caption, resize, persists', async ({ context, page }) => {
  const p = await createPage(context, `Imagen ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 300; c.height = 160;
    const g = c.getContext('2d')!; g.fillStyle = '#c33'; g.fillRect(0, 0, 300, 160);
    const blob = await new Promise<Blob>((r) => c.toBlob((x) => r(x!), 'image/png'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'pegada.png', { type: 'image/png' }));
    document.querySelector('.bn-editor[contenteditable=true]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const img = page.locator('.bn-editor [data-content-type="image"] img');
  await expect(img).toBeVisible({ timeout: 10000 });
  await expect.poll(async () => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await img.click();
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Editar leyenda' }).click();
  await expect(page.locator('input:focus')).toBeVisible();
  await page.keyboard.type('Pie de foto');
  await page.keyboard.press('Enter');
  await expect(page.locator('.bn-file-caption')).toHaveText('Pie de foto');
  // resize: drag the right handle left
  await img.hover();
  const wBefore = (await img.boundingBox())!.width;
  const h = page.locator('.bn-resize-handle').last();
  const hb = (await h.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await page.mouse.down();
  await page.mouse.move(hb.x - 60, hb.y + hb.height / 2, { steps: 8 }); await page.mouse.up();
  await expect.poll(async () => (await img.boundingBox())!.width).toBeLessThan(wBefore - 30);
  await saved(page);
  const props = () => apiGet<WikiPage>(context, `/api/pages/${p.id}`).then((r) => r.content.find((b) => b.type === 'image')!.props as { caption?: string; previewWidth?: number });
  await expect.poll(async () => (await props()).caption).toBe('Pie de foto');
  await expect.poll(async () => (await props()).previewWidth).toBeLessThan(wBefore - 30);
  await page.reload();
  await expect(page.locator('.bn-file-caption')).toHaveText('Pie de foto');
});

test('y) slash "Página" makes a subpage + mention; "Duplicar" copies a block; text colour + highlight persist', async ({ context, page }) => {
  const p = await createPage(context, `Varios ${uniq()}`, [para('Bloque original'), emptyPara()]);
  await open(page, p.id);
  const ed = page.locator('.bn-editor');
  // duplicate
  await ed.getByText('Bloque original').hover();
  await page.locator('.bn-side-menu [draggable=true]').first().click();
  await page.getByRole('menuitem', { name: 'Duplicar' }).click();
  await expect(ed.getByText('Bloque original')).toHaveCount(2);
  // colour + highlight on a selection
  await ed.getByText('Bloque original').first().click();
  await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
  await page.getByRole('button', { name: 'Colores' }).click();
  await page.locator('[data-test="text-color-red"]').click();
  await expect(ed.locator('[data-style-type="textColor"][data-value="red"]').first()).toBeVisible();
  await page.keyboard.press('Shift+Home'); await page.keyboard.press('Shift+End');
  await page.getByRole('button', { name: 'Colores' }).click();
  await page.locator('[data-test="background-color-red"]').click();
  await expect(ed.locator('[data-style-type="backgroundColor"][data-value="red"]').first()).toBeVisible();
  // slash page
  await ed.locator('p, .bn-inline-content').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type('/Página');
  await page.locator('.bn-suggestion-menu-item', { hasText: 'Crea una subpágina' }).first().click();
  await expect(ed.locator('.n-mention')).toHaveCount(1);
  await saved(page);
  const kids = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  expect(kids.children.length).toBe(1);
  expect(JSON.stringify(kids.content)).toContain('pageMention');
  await page.reload();
  await expect(ed.locator('[data-style-type="textColor"][data-value="red"]').first()).toBeVisible();
  await expect(ed.locator('[data-style-type="backgroundColor"][data-value="red"]').first()).toBeVisible();
  await expect(ed.locator('.n-mention')).toHaveCount(1);
  await ed.locator('.n-mention').click();
  await expect(page).toHaveURL(new RegExp(`/p/${kids.children[0].id}$`));
});

test('z) mobile 375: type, slash menu, save, navigate through the sidebar', async ({ browser, context }) => {
  const a = await createPage(context, `Móvil A ${uniq()}`, [emptyPara()]);
  const b = await createPage(context, `Móvil B ${uniq()}`);
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100', hasTouch: true });
  await login(ctx);
  const m = await ctx.newPage();
  await open(m, a.id);
  await editorBox(m).click();
  await m.keyboard.type('Escrito en el móvil');
  await m.keyboard.press('Enter');
  await m.keyboard.type('/recuadro');
  await expect(m.locator('.bn-suggestion-menu')).toBeVisible();
  const box = (await m.locator('.bn-suggestion-menu').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(376);
  await m.keyboard.press('Enter');
  await m.keyboard.type('aviso móvil');
  await saved(m);
  const got = await apiGet<WikiPage>(context, `/api/pages/${a.id}`);
  expect(JSON.stringify(got.content)).toContain('Escrito en el móvil');
  expect(JSON.stringify(got.content)).toContain('callout');
  expect(await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await m.getByRole('button', { name: 'Abrir menú' }).click();
  await m.locator(`[data-page="${b.id}"] .n-tree-link`).click();
  await expect(m).toHaveURL(new RegExp(`/p/${b.id}$`));
  await expect(m.getByRole('complementary', { name: 'Barra lateral' })).not.toBeInViewport();
  await ctx.close();
});

test('ed-a) slash menu finds blocks by Spanish words without accents (titulo, tarea, codigo, separador)', async ({ context, page }) => {
  const p = await createPage(context, `Slash ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  // codigo goes last: Enter inside a code block adds a line instead of a new block
  const want: [string, string][] = [['titulo', 'heading'], ['tarea', 'checkListItem'], ['separador', 'divider'], ['codigo', 'codeBlock']];
  await editorBox(page).click();
  for (const [word, type] of want) {
    await page.keyboard.type(`/${word}`);
    await expect(page.locator('.bn-suggestion-menu-item').first()).toBeVisible();
    await page.keyboard.press('Enter');
    if (type !== 'divider') await page.keyboard.type(`x${word}`);
    if (type !== 'codeBlock') await page.keyboard.press('Enter');
    if (type === 'checkListItem') await page.keyboard.press('Enter'); // empty item → paragraph
  }
  await saved(page);
  const types = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.map((b) => b.type);
  for (const [, t] of want) expect(types).toContain(t);
});

test('ed-b) code block: language picker, persists; the code is not styled like inline code', async ({ context, page }) => {
  const p = await createPage(context, `Código ${uniq()}`, [{ type: 'codeBlock', props: { language: 'text' }, content: [{ type: 'text', text: 'let x = 1', styles: {} }], children: [] } as Block]);
  await open(page, p.id);
  await page.locator('[data-content-type="codeBlock"] select').selectOption('python');
  await saved(page);
  expect(JSON.stringify((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content)).toContain('"language":"python"');
  await page.reload();
  await expect(page.locator('[data-content-type="codeBlock"] select')).toHaveValue('python');
  await expect(page.locator('[data-content-type="codeBlock"] code')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('ed-c) clicking under the last block keeps writing there, also after a divider', async ({ context, page }) => {
  const p = await createPage(context, `Final ${uniq()}`, [para('arriba'), { type: 'divider', props: {}, children: [] } as unknown as Block]);
  await open(page, p.id);
  const tail = (await page.locator('.n-tail').boundingBox())!;
  await page.mouse.click(tail.x + 100, tail.y + 40);
  await page.keyboard.type('escrito debajo');
  await saved(page);
  const c = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content;
  expect(JSON.stringify(c.at(-1))).toContain('escrito debajo');
  expect(c.at(-2)?.type).toBe('divider');
});

test('ed-c2) clicking under a final code block starts a new paragraph instead of typing into the code', async ({ context, page }) => {
  const p = await createPage(context, `Código final ${uniq()}`, [{ type: 'codeBlock', props: { language: 'text' }, content: [{ type: 'text', text: 'x = 1', styles: {} }], children: [] } as unknown as Block]);
  await open(page, p.id);
  const tail = (await page.locator('.n-tail').boundingBox())!;
  await page.mouse.click(tail.x + 100, tail.y + 40);
  await page.keyboard.type('fuera del código');
  await saved(page);
  const c = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content;
  expect(c.at(-2)?.type).toBe('codeBlock');
  expect(JSON.stringify(c.at(-1))).toContain('fuera del código');
});

test('ed-d) a page too big for keepalive asks before leaving and still saves', async ({ context, page }) => {
  const big = Array.from({ length: 1200 }, (_, i) => para(`Texto inventado número ${i} para llenar la página de prueba`));
  const p = await createPage(context, `Grande ${uniq()}`, big);
  await open(page, p.id);
  const kinds: string[] = [];
  page.on('dialog', (d) => { kinds.push(d.type()); void d.dismiss(); });
  await page.locator('.bn-block-content[data-content-type="paragraph"]').first().click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('cambio grande');
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => kinds).toContain('beforeunload');
  await expect.poll(async () => JSON.stringify((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content), { timeout: 15_000 }).toContain('cambio grande');
});

test('ed-e) mobile 375: the formatting toolbar stays inside the screen and the closed sidebar casts no shadow', async ({ browser, context }) => {
  const a = await createPage(context, `Barra ${uniq()}`, [para('Texto para seleccionar')]);
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100', hasTouch: true });
  await login(ctx);
  const m = await ctx.newPage();
  await open(m, a.id);
  await m.getByText('Texto para seleccionar').dblclick();
  const tb = m.locator('.bn-toolbar');
  await expect(tb).toBeVisible();
  const box = (await tb.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(376);
  expect(await m.getByRole('complementary', { name: 'Barra lateral' }).evaluate((e) => getComputedStyle(e).boxShadow)).toBe('none');
  await ctx.close();
});

test('ed-f) @ finds pages by several words without accents, and pages sharing a title never leave stale rows', async ({ context, page }) => {
  const word = uniq();
  await createPage(context, `Política ${word}`); await createPage(context, `Política ${word}`); // same title twice
  const target = await createPage(context, `Política ${word} de vacaciones`);
  const p = await createPage(context, `Menciones ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await page.keyboard.type(`ver @politica ${word}`);
  await expect(page.locator('.bn-suggestion-menu-item')).toHaveCount(3);
  await page.keyboard.type(' vac');
  await expect(page.locator('.bn-suggestion-menu-item')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await saved(page);
  expect(JSON.stringify((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content)).toContain(target.id);
});

test('ed-g) an expired session while typing does not throw the text away: it warns, then saves once signed in again', async ({ context, page }) => {
  const p = await createPage(context, `Sesión ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await page.route('**/api/pages/*', (r) => (r.request().method() === 'PATCH' ? r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized","message":"Inicia sesión para continuar"}' }) : r.continue()));
  await editorBox(page).click();
  await page.keyboard.type('texto que no se pierde');
  await expect(page.locator('.n-toast')).toContainText('Tu sesión expiró', { timeout: 8000 });
  expect(new URL(page.url()).pathname).toBe(`/p/${p.id}`); // still on the page, not on the login
  await expect(editorBox(page)).toContainText('texto que no se pierde');
  await page.unroute('**/api/pages/*');
  await expect(page.locator('.n-status')).toHaveText('Guardado', { timeout: 10_000 });
  expect(JSON.stringify((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content)).toContain('texto que no se pierde');
});

test('nav-a) search ranks the exact title first, finds plurals, words inside a database row, highlights, and survives a typo', async ({ context, page }) => {
  const token = `zq${uniq()}`;
  const body = await createPage(context, `Notas varias ${uniq()}`, [para(`aquí se habla de ${token} procesos internos`)]);
  const prefix = await createPage(context, `Procesos de ${token}`);
  const exact = await createPage(context, `Proceso ${token}`);
  const dbp = await createPageWithDb(context, `Directorio ${uniq()}`, [`Zoraida ${token}`]);
  await page.goto('/');
  await expect(page.getByRole('complementary', { name: 'Barra lateral' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByLabel('Buscar en la wiki');
  await input.fill(`procesos ${token}`); // plural query, exact page is singular
  const rows = page.locator('button[role=option]'); // not the language picker's options
  await expect(rows.first()).toContainText(`Proceso ${token}`);
  await expect(rows.nth(1)).toContainText(`Procesos de ${token}`);
  await expect(rows.first().locator('mark').first()).toBeVisible();
  const ids = await page.evaluate(async (q) => (await (await fetch(`/api/search?q=${encodeURIComponent(q)}`)).json()).map((h: { id: string }) => h.id), `procesos ${token}`);
  expect(ids.slice(0, 3)).toEqual([exact.id, prefix.id, body.id]);
  // a word that only lives in a database row
  await input.fill(`zoraida ${token}`);
  const row = page.getByRole('option', { name: new RegExp(`Zoraida ${token}`) });
  await expect(row).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/p/${dbp.page.id}$`));
  // typo in a title
  await expect(page.getByRole('complementary', { name: 'Barra lateral' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByLabel('Buscar en la wiki').fill(`prcoesos ${token}`);
  await expect(page.getByRole('option', { name: new RegExp(`Proceso ${token}`) }).first()).toBeVisible();
});

test('nav-b) a link to a missing page: "Página no encontrada", no page menu; tab title follows the page', async ({ context, page }) => {
  await page.goto('/p/no-existe-' + uniq());
  await expect(page.getByTestId('not-found')).toBeVisible();
  await expect(page.locator('.n-crumbs')).toHaveText('Página no encontrada');
  await expect(page.getByLabel('Más acciones de la página')).toHaveCount(0);
  const p = await createPage(context, `Título pestaña ${uniq()}`);
  await open(page, p.id);
  await expect(page).toHaveTitle(`${p.title} · Wiki de Acme`);
});

test('nav-c) dropping a page into a collapsed one opens it', async ({ context, page }) => {
  const a = await createPage(context, `Destino ${uniq()}`);
  const b = await createPage(context, `Movida ${uniq()}`);
  await page.goto('/');
  const rowA = page.locator(`[data-page="${a.id}"]`);
  await expect(rowA).toBeVisible();
  await page.locator(`[data-page="${b.id}"]`).dragTo(rowA, { targetPosition: { x: 60, y: (await rowA.boundingBox())!.height / 2 } });
  await expect(page.locator(`[data-page="${b.id}"]`)).toBeVisible(); // under A, now visible without clicking the chevron
  await expect.poll(async () => (await apiGet<WikiPage>(context, `/api/pages/${b.id}`)).parentId).toBe(a.id);
});

test('nav-d) a page with bold+code text opens (imported content used to crash the editor)', async ({ context, page }) => {
  const word = `cmd${uniq()}`;
  const p = await createPage(context, `Código ${uniq()}`, [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: word, styles: { bold: true, code: true } }], children: [] } as unknown as Block]);
  await open(page, p.id);
  await expect(page.locator('.bn-editor code', { hasText: word })).toBeVisible();
});

test('up-a) slash "Archivo" uploads a PDF; it stays after reload and downloads with its name', async ({ context, page }) => {
  const p = await createPage(context, `Adjuntos ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await page.keyboard.type('/archivo');
  await page.keyboard.press('Enter');
  await page.locator('.bn-file-panel input[type=file], .bn-panel input[type=file]').first().setInputFiles({ name: 'contrato prueba.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 inventado') });
  await expect(page.locator('.bn-editor')).toContainText('contrato prueba.pdf');
  await expect(page.locator('.n-status')).toHaveText('Guardado', { timeout: 10_000 });
  const saved = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  const url = JSON.stringify(saved.content).match(/file:[0-9a-f-]{36}/)?.[0];
  expect(url).toBeTruthy();
  const r = await context.request.get(`/api/files/${url!.slice(5)}`);
  expect(r.status()).toBe(200);
  expect(await r.text()).toContain('%PDF');
  await page.reload();
  await expect(page.locator('.bn-editor')).toContainText('contrato prueba.pdf');
});

test('col-a) slash "columnas": type in each, reload keeps them side by side, stack at 375px, search finds text inside, readers see them', async ({ browser, context, page }) => {
  const p = await createPage(context, `Layout lado a lado ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  const left = `izq${uniq()}`, right = `der${uniq()}`;
  await editorBox(page).click();
  await page.keyboard.type('/dos columnas');
  await page.keyboard.press('Enter');
  await expect(page.locator('.bn-block-column')).toHaveCount(2);
  await page.keyboard.type(left);
  await page.locator('.bn-block-column').nth(1).locator('.bn-inline-content').first().click();
  await page.keyboard.type(right);
  await saved(page);
  await page.reload();
  const cols = page.locator('.bn-block-column');
  await expect(cols).toHaveCount(2);
  await expect(cols.nth(0)).toContainText(left);
  await expect(cols.nth(1)).toContainText(right);
  const [a, b] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(b.x).toBeGreaterThan(a.x + a.width - 1); expect(Math.abs(b.y - a.y)).toBeLessThan(4);
  const got = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  const list = got.content.find((x) => x.type === 'columnList')!;
  expect(list.children.map((c) => c.type)).toEqual(['column', 'column']);
  expect(JSON.stringify(await apiGet(context, `/api/search?q=${right}`))).toContain(p.id);
  // narrow screens stack the columns
  await page.setViewportSize({ width: 375, height: 812 });
  const [c, d] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(d.y).toBeGreaterThan(c.y + c.height - 1);
  // readers get the same layout
  test.skip(!READER_EMAIL, 'E2E_READER_EMAIL not set');
  const ctxR = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
  await login(ctxR, READER_EMAIL);
  const r = await ctxR.newPage();
  await r.goto(`/p/${p.id}`);
  await expect(r.locator('.bn-block-column')).toHaveCount(2);
  await expect(r.locator('.bn-block-column').nth(1)).toContainText(right);
  await ctxR.close();
});

test('col-b) column widths persist after reload', async ({ context, page }) => {
  const col = (w: number, t: string) => ({ type: 'column', props: { width: w }, content: undefined, children: [para(t)] }) as unknown as Block;
  const list = { type: 'columnList', props: {}, children: [col(1, 'uno'), col(3, 'dos')] } as unknown as Block;
  const p = await createPage(context, `Ancho ${uniq()}`, [list]);
  await open(page, p.id);
  const cols = page.locator('.bn-block-column');
  const [a, b] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(b.width / a.width).toBeGreaterThan(2);
  // drag the divider to the right and check the saved widths change
  const x = a.x + a.width + 12;
  await page.mouse.move(x, a.y + 10); await page.mouse.down(); await page.mouse.move(x + 150, a.y + 10, { steps: 8 }); await page.mouse.up();
  await saved(page);
  await page.reload();
  const [a2, b2] = [(await page.locator('.bn-block-column').nth(0).boundingBox())!, (await page.locator('.bn-block-column').nth(1).boundingBox())!];
  expect(b2.width / a2.width).toBeLessThan(b.width / a.width);
  const got = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  expect(got.content[0].children.map((c) => (c.props as { width: number }).width)).not.toEqual([1, 3]);
});

test('turn-a) block menu "Convertir en" changes the type and keeps the text, for a single block', async ({ context, page }) => {
  const p = await createPage(context, `Convertir ${uniq()}`, [para('Primer bloque'), para('Segundo bloque')]);
  await open(page, p.id);
  const ed = page.locator('.bn-editor');
  const turn = async (text: string, label: string) => {
    await ed.getByText(text).hover();
    await page.locator('.bn-side-menu [draggable=true]').first().click();
    await page.getByRole('menuitem', { name: 'Convertir en' }).hover();
    await page.getByRole('menuitem', { name: label, exact: true }).click();
  };
  const types = async () => (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.map((b) => `${b.type}${(b.props as { level?: number }).level ?? ''}`);
  await turn('Primer bloque', 'Título 2');
  await saved(page);
  expect(await types()).toEqual(['heading2', 'paragraph']);
  await turn('Primer bloque', 'Lista de tareas');
  await turn('Segundo bloque', 'Aviso');
  await saved(page);
  expect(await types()).toEqual(['checkListItem', 'callout']);
  await turn('Segundo bloque', 'Código');
  await saved(page);
  expect(await types()).toEqual(['checkListItem', 'codeBlock']);
  const after = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  expect(JSON.stringify(after.content)).toContain('Primer bloque');
  expect(JSON.stringify(after.content)).toContain('Segundo bloque');
});

test('srch-a) search finds page properties (below a title match) and keeps ñ apart from n', async ({ context, page }) => {
  const tk = uniq();
  const byTitle = await createPage(context, `Zafiro${tk} resumen`);
  const byProp = await createPage(context, `Otra hoja ${tk}`);
  await apiSend(context, 'PATCH', `/api/pages/${byProp.id}`, { version: byProp.version, props: { Dueño: `Zafiro${tk} Lopez` } });
  const withN = await createPage(context, `Cuñado${tk}`);
  const plain = await createPage(context, `Cunado${tk}`);
  const ids = (q: string) => page.evaluate(async (x) => (await (await fetch(`/api/search?q=${encodeURIComponent(x)}`)).json()).map((h: { id: string }) => h.id), q);
  await open(page, byTitle.id);
  expect(await ids(`zafiro${tk}`)).toEqual([byTitle.id, byProp.id]);
  expect(await ids(`cuñado${tk}`)).toEqual([withN.id]);
  expect(await ids(`cunado${tk}`)).toEqual([plain.id]);
  // the modal highlights ñ only where it is typed
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByLabel('Buscar en la wiki').fill(`cuñado${tk}`);
  await expect(page.getByRole('option', { name: `Cuñado${tk}` })).toBeVisible();
  await expect(page.getByRole('option', { name: `Cunado${tk}` })).toHaveCount(0);
});

test('col-c) dragging a block onto the right edge of another puts them side by side', async ({ context, page }) => {
  const a = `bloqueA${uniq()}`, b = `bloqueB${uniq()}`;
  const p = await createPage(context, `Arrastre lado ${uniq()}`, [para(a), para(b), para('cola')]);
  await open(page, p.id);
  const ed = page.locator('.bn-editor');
  const target = (await ed.getByText(a).boundingBox())!;
  const edBox = (await ed.boundingBox())!;
  await ed.getByText(b).hover();
  const h = (await page.locator('.bn-side-menu [draggable=true]').first().boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  const x = edBox.x + edBox.width - 30, y = target.y + target.height / 2;
  await page.mouse.move(x - 100, y, { steps: 10 });
  await page.mouse.move(x, y, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator('.bn-block-column')).toHaveCount(2);
  await saved(page);
  const got = await apiGet<WikiPage>(context, `/api/pages/${p.id}`);
  const list = got.content.find((x) => x.type === 'columnList')!;
  expect(JSON.stringify(list)).toContain(a);
  expect(JSON.stringify(list)).toContain(b);
});

test('col-d) columns: caret next to the divider, Enter stays inside, resize undoes in one step, left-edge drop, last column unwraps', async ({ context, page }) => {
  const col = (w: number, t: string) => ({ type: 'column', props: { width: w }, children: [para(t)] }) as unknown as Block;
  const p = await createPage(context, `ColD ${uniq()}`, [{ type: 'columnList', props: {}, children: [col(2, 'uno'), col(1, 'dos')] } as unknown as Block, para('suelto')]);
  await open(page, p.id);
  type Node = { type: string; props?: { width?: number }; content?: { text: string }[]; children?: Node[] };
  const shape = (b: Node): unknown => (b.children?.length ? { [b.type === 'column' ? `w${b.props!.width!.toFixed(2)}` : b.type]: b.children.map(shape) } : (b.content ?? []).map((c) => c.text).join(''));
  const doc = async () => { await saved(page); return (await apiGet<{ content: Node[] }>(context, `/api/pages/${p.id}`)).content.map(shape); };
  const cols = page.locator('.bn-block-column');
  const box = async (l: ReturnType<typeof page.locator>) => (await l.boundingBox())!;
  // the first letters of a column are inside the divider's grab zone: a click there still places the caret
  const b = await box(cols.nth(1));
  await page.mouse.click(b.x + 14, b.y + 15);
  await page.keyboard.press('End');
  for (const k of ['Enter', 'Enter', 'x']) await page.keyboard.press(k);
  await expect.poll(doc).toEqual([{ columnList: [{ 'w2.00': ['uno'] }, { 'w1.00': ['dos', '', 'x'] }] }, 'suelto']);
  // resize: the neighbor absorbs the change and one undo restores both
  await page.waitForTimeout(600); // past the undo grouping delay
  const a = await box(cols.nth(0));
  await page.mouse.move(a.x + a.width - 5, a.y + 50); await page.mouse.down(); await page.mouse.move(a.x + a.width - 105, a.y + 50, { steps: 5 }); await page.mouse.up();
  expect((await box(cols.nth(0))).width).toBeLessThan(a.width - 80);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => Math.round((await box(cols.nth(0))).width)).toBe(Math.round(a.width));
  // drop on the left edge: a new first column of width 1, the others averaged to 1
  const drag = async (text: string, to: [number, number]) => {
    const s = await box(page.locator('.bn-inline-content', { hasText: text }).first());
    await page.mouse.move(s.x + 5, s.y + 8);
    const h = await box(page.locator('.bn-side-menu [draggable=true]').first());
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await page.mouse.down();
    await page.mouse.move(to[0] + 60, to[1], { steps: 8 }); await page.mouse.move(...to, { steps: 8 }); await page.mouse.move(...to); await page.mouse.up();
  };
  await drag('suelto', [a.x - 4, a.y + 15]);
  await expect.poll(doc).toEqual([{ columnList: [{ 'w1.00': ['suelto'] }, { 'w1.33': ['uno'] }, { 'w0.67': ['dos', '', 'x'] }] }]);
  // deleting a column's only block removes the column; a single column left unwraps
  for (const t of ['suelto', 'uno']) {
    const s = await box(page.locator('.bn-inline-content', { hasText: t }).first());
    await page.mouse.move(s.x + 5, s.y + 8);
    await page.locator('.bn-side-menu [draggable=true]').first().click();
    await page.getByRole('menuitem', { name: 'Eliminar' }).click();
  }
  await expect.poll(doc).toEqual(['dos', '', 'x']);
});
