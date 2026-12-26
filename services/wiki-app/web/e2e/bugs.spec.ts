import { expect, test } from '@playwright/test';
import type { Block, Database, Page as WikiPage } from '../../shared/contract.ts';
import { READER_EMAIL, apiGet, apiSend, createPage, createPageWithDb, editorBox, emptyPara, login, open, para, saved, uniq } from './helpers.ts';

test.beforeEach(async ({ context }) => { await login(context); });

const paste = (page: import('@playwright/test').Page, d: Record<string, string>) => page.evaluate((d) => {
  const dt = new DataTransfer(); for (const [k, v] of Object.entries(d)) dt.setData(k, v);
  document.querySelector('.bn-editor[contenteditable=true]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, d);
const dbBlocks = (blocks: Block[]) => blocks.filter((b) => b.type === 'database').map((b) => (b.props as { databaseId: string }).databaseId);

// ── 1. expired session on database writes ──
test('bug1) database edits with an expired session keep the change, show the toast and save once the session is back', async ({ context, page }) => {
  const { page: p, db: db0, rows, titleCol } = await createPageWithDb(context, `Sesión ${uniq()}`, ['Fila']);
  void db0;
  await open(page, p.id);
  let expired = true;
  await page.route('**/api/{databases,rows}/**', (route) => (expired && route.request().method() !== 'GET'
    ? route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized","message":"Inicia sesión para continuar"}' })
    : route.fallback()));
  // cell edit (row saver), title edit (database saver), new row, delete row
  await page.locator('[data-row]').first().getByLabel('Nombre').fill('Editada sin sesión'); await page.keyboard.press('Enter');
  await page.getByLabel('Título de la base de datos').fill('Título sin sesión');
  await page.getByRole('button', { name: '＋ Nuevo' }).click();
  await expect(page.getByRole('alert')).toContainText('Tu sesión expiró');
  expect(new URL(page.url()).pathname).toBe(`/p/${p.id}`); // no redirect to the login
  await expect(page.locator('[data-row]').first().getByLabel('Nombre')).toHaveValue('Editada sin sesión');
  expired = false; // session is back: everything pending is saved without touching the page
  await expect.poll(async () => {
    const d = await apiGet<Database>(context, `/api/databases/${(await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.find((b) => b.type === 'database')!.props.databaseId}`);
    return [d.title, d.rows.length, d.rows.find((r) => r.id === rows[0].id)?.cells[titleCol.id]];
  }, { timeout: 20_000 }).toEqual(['Título sin sesión', 2, 'Editada sin sesión']);
  expect(new URL(page.url()).pathname).toBe(`/p/${p.id}`);
});

// ── 2. duplicating a database block copies the database ──
test('bug2) "Duplicar" on a database block makes an independent copy (columns, views, rows with content)', async ({ context, page }) => {
  const { page: p, db, rows, titleCol } = await createPageWithDb(context, `Duplicar db ${uniq()}`, ['Uno', 'Dos']);
  const d1 = await apiSend<Database>(context, 'PATCH', `/api/databases/${db.id}`, { version: db.version, title: 'Tareas', columns: [...db.columns, { id: 'cn', name: 'Notas', type: 'text' }] });
  await apiSend(context, 'PATCH', `/api/rows/${rows[0].id}`, { version: rows[0].version, cells: { cn: 'nota uno' }, content: [para('cuerpo de la fila')] });
  await open(page, p.id);
  await page.locator('.n-db-block').first().hover({ position: { x: 5, y: 5 } });
  await page.locator('.bn-side-menu [draggable=true]').first().click();
  await page.getByRole('menuitem', { name: 'Duplicar' }).click();
  await expect(page.getByTestId('database')).toHaveCount(2);
  await saved(page);
  const ids = dbBlocks((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(db.id);
  expect(ids[1]).not.toBe(db.id);
  const copy = await apiGet<Database>(context, `/api/databases/${ids[1]}`);
  expect([copy.title, copy.columns, copy.views, copy.pageId]).toEqual([d1.title, d1.columns, d1.views, p.id]);
  expect(copy.rows.map((r) => r.cells[titleCol.id])).toEqual(['Uno', 'Dos']);
  expect(copy.rows[0].cells.cn).toBe('nota uno');
  expect(copy.rows[0].content).toEqual([expect.objectContaining({ type: 'paragraph' })]);
  expect(copy.rows.some((r) => rows.some((o) => o.id === r.id))).toBe(false);
  // editing the copy leaves the original alone
  await apiSend(context, 'POST', `/api/databases/${ids[1]}/rows`, { cells: { [titleCol.id]: 'Solo en la copia' } });
  expect((await apiGet<Database>(context, `/api/databases/${db.id}`)).rows).toHaveLength(2);
});

test('bug2) pasting a database block onto another page copies it; a reader never creates copies', async ({ browser, context, page }) => {
  const { page: src, db } = await createPageWithDb(context, `Origen ${uniq()}`, ['Fila A']);
  const dst = await createPage(context, `Destino ${uniq()}`, [emptyPara()]);
  // the pasted block comes from the clipboard of another page: same databaseId, different page
  await apiSend(context, 'PATCH', `/api/pages/${dst.id}`, { version: dst.version, content: [{ type: 'database', props: { databaseId: db.id }, children: [] }, emptyPara()] });
  // a reader opening the destination must not create anything
  if (READER_EMAIL) {
    const rc = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
    await login(rc, READER_EMAIL);
    const rp = await rc.newPage(); await rp.goto(`/p/${dst.id}`); await expect(rp.getByTestId('database')).toBeVisible();
    expect(dbBlocks((await apiGet<WikiPage>(context, `/api/pages/${dst.id}`)).content)).toEqual([db.id]);
    await rc.close();
  }
  await open(page, dst.id);
  await expect(page.getByTestId('database').getByRole('textbox', { name: 'Nombre' })).toBeVisible(); // loaded: the table no longer pushes the line below it
  await page.locator('.bn-editor .bn-block-content').last().click();
  await page.waitForTimeout(150); // on Linux the editor drops a key pressed a few ms after a click
  await page.keyboard.type('x'); // any edit (a real paste fires the same change)
  await expect.poll(async () => dbBlocks((await apiGet<WikiPage>(context, `/api/pages/${dst.id}`)).content)[0], { timeout: 15_000 }).not.toBe(db.id);
  const mine = dbBlocks((await apiGet<WikiPage>(context, `/api/pages/${dst.id}`)).content)[0];
  const copy = await apiGet<Database>(context, `/api/databases/${mine}`);
  expect(copy.pageId).toBe(dst.id);
  expect(copy.rows).toHaveLength(1);
  void src;
});

test('bug2) server: duplicate endpoint works and readers get 403 (🔒 cases are in server/test/api.test.ts)', async ({ browser, context }) => {
  const { db } = await createPageWithDb(context, `Origen api ${uniq()}`, ['x']);
  const dst = await createPage(context, `Destino api ${uniq()}`, [emptyPara()]);
  const r = await apiSend<Database>(context, 'POST', `/api/databases/${db.id}/duplicate`, { pageId: dst.id });
  expect(r.id).not.toBe(db.id);
  expect(r.pageId).toBe(dst.id);
  if (READER_EMAIL) {
    const rc = await browser.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100' });
    await login(rc, READER_EMAIL);
    const res = await rc.request.post(`/api/databases/${db.id}/duplicate`, { data: { pageId: dst.id }, headers: { origin: new URL(process.env.E2E_BASE_URL ?? 'http://localhost:3100').origin } });
    expect(res.status()).toBe(403);
    await rc.close();
  }
});

// ── 3. Enter inside a callout ──
test('bug3) Enter inside a callout adds a line; Enter on an empty last line leaves it', async ({ context, page }) => {
  const co = { type: 'callout', props: { emoji: '💡', color: 'default' }, content: [{ type: 'text', text: 'Aviso', styles: {} }], children: [] } as unknown as Block;
  const p = await createPage(context, `Recuadro ${uniq()}`, [co, para('Después')]);
  await open(page, p.id);
  await page.locator('.n-callout-text').click(); await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('segunda línea');
  await expect(page.locator('.n-callout')).toHaveCount(1);
  await expect(page.locator('.n-callout')).toContainText('segunda línea');
  await expect(page.locator('.bn-block-content[data-content-type="callout"]')).toHaveCount(1);
  // Enter, Enter → leaves the callout into a new paragraph
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  await page.keyboard.type('fuera');
  await saved(page);
  const blocks = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content;
  expect(blocks.map((b) => b.type)).toEqual(['callout', 'paragraph', 'paragraph']);
  expect(JSON.stringify(blocks[0].content)).toContain('segunda línea');
  expect(JSON.stringify(blocks[0].content)).not.toContain('fuera');
  expect(JSON.stringify(blocks[1].content)).toContain('fuera');
});

// ── 4. plain-text paste ──
test('bug4) pasting multi-line plain text makes one paragraph per line; html and markdown pastes keep working', async ({ context, page }) => {
  const p = await createPage(context, `Pegar ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await editorBox(page).click();
  await paste(page, { 'text/plain': 'primera línea\nsegunda línea\n\ntercera línea' });
  await saved(page);
  let blocks = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content;
  const texts = blocks.filter((b) => JSON.stringify(b.content ?? []).length > 2).map((b) => (b.content as { text: string }[]).map((c) => c.text).join('|'));
  expect(texts).toEqual(['primera línea', 'segunda línea', 'tercera línea']);
  expect(JSON.stringify(blocks)).not.toContain('\\n');
  await page.keyboard.press('Enter');
  await paste(page, { 'text/html': '<h2>Pegado</h2><p>con <strong>negrita</strong></p>', 'text/plain': 'Pegado con negrita' });
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  await paste(page, { 'text/plain': '- uno\n- dos' });
  await expect.poll(async () => { blocks = (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content; return [blocks.some((b) => b.type === 'heading'), blocks.filter((b) => b.type === 'bulletListItem').length]; }).toEqual([true, 2]);
});

// ── 5. Tab never leaves the editor ──
test('bug5) Tab on the first block (and Shift+Tab) keeps focus inside the editor', async ({ context, page }) => {
  const p = await createPage(context, `Tab ${uniq()}`, [para('Primero'), para('Segundo')]);
  await open(page, p.id);
  await page.getByText('Primero', { exact: true }).click();
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.bn-editor'))).toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.bn-editor'))).toBe(true);
  // a block that can nest still nests
  await page.getByText('Segundo', { exact: true }).click(); await page.keyboard.press('Tab');
  await expect(page.locator('.bn-block-group .bn-block-group')).toHaveCount(1);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.bn-block-group .bn-block-group')).toHaveCount(0);
  void uniq;
});
