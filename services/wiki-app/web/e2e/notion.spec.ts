import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { Block, Database, DbView, Page as WikiPage, SyncedBlock } from '../../shared/contract.ts';
import { READER_EMAIL, apiGet, apiSend, createPage, createPageWithDb, emptyPara, login, open, para, saved, uniq } from './helpers.ts';

test.beforeEach(async ({ context }) => { await login(context); });

const SHOTS = process.env.E2E_SHOTS;
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };
const block = (type: string, props: object = {}) => ({ type, props, children: [] }) as unknown as Block;
const heading = (text: string, level = 1) => ({ type: 'heading', props: { level }, content: [{ type: 'text', text, styles: {} }], children: [] }) as unknown as Block;
const put = (c: BrowserContext, p: { id: string }, content: Block[]) => apiGet<WikiPage>(c, `/api/pages/${p.id}`).then((x) => apiSend<WikiPage>(c, 'PATCH', `/api/pages/${p.id}`, { version: x.version, content }));
const getDb = (c: BrowserContext, id: string) => apiGet<Database>(c, `/api/databases/${id}`);
const setDb = async (c: BrowserContext, id: string, b: object) => apiSend<Database>(c, 'PATCH', `/api/databases/${id}`, { version: (await getDb(c, id)).version, ...b });
const more = (page: Page) => page.getByRole('button', { name: 'Más acciones de la página' });
const slash = async (page: Page, q: string, item: string) => { await page.keyboard.type(`/${q}`); await page.locator('.bn-suggestion-menu-item', { hasText: item }).first().click(); };
const phone = { width: 375, height: 760 };
const noSideScroll = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

test('n-a) contents, full width and duplicate', async ({ context, page }) => {
  const t = `Índice ${uniq()}`;
  const p = await createPage(context, t, [emptyPara(), heading('Primero'), ...Array.from({ length: 30 }, (_, i) => para(`relleno ${i}`)), heading('Segundo', 2), para('fin')]);
  await open(page, p.id);
  await page.locator('.bn-editor .bn-inline-content').first().click();
  await slash(page, 'indice', 'Índice');
  const toc = page.getByTestId('toc');
  await expect(page.locator('h1.bn-inline-content')).toHaveCSS('font-size', '30px');
  await expect(toc.getByRole('button')).toHaveText(['Primero', 'Segundo']);
  await saved(page);
  await toc.getByRole('button', { name: 'Segundo' }).click();
  await expect(page.locator('.bn-editor h2, .bn-editor [data-content-type=heading]', { hasText: 'Segundo' }).first()).toBeInViewport();
  await page.locator('[data-content-type=heading]', { hasText: 'Segundo' }).click(); await page.keyboard.type('Z');
  await expect(toc.getByRole('button').nth(1)).toContainText('Z');
  await saved(page);

  await page.evaluate(() => scrollTo(0, 0));
  const w = () => page.locator('.n-editor-wrap').evaluate((e) => e.getBoundingClientRect().width);
  const before = await w();
  await more(page).click(); await page.getByRole('menuitemcheckbox', { name: 'Ancho completo' }).click();
  await expect.poll(w).toBeGreaterThan(before + 50);
  // the option does not count as an edit: writing goes on without a conflict
  await page.locator('[data-content-type=paragraph]', { hasText: 'relleno 0' }).click(); await page.keyboard.type('sigo'); await saved(page);
  await expect(page.locator('.n-toast')).toHaveCount(0);
  await page.reload(); await expect.poll(w).toBeGreaterThan(before + 50);
  await shot(page, 'toc-ancho');

  await more(page).click(); await page.getByRole('button', { name: 'Duplicar página' }).click();
  await expect(page.getByLabel('Título de la página')).toHaveValue(`${t} (copia)`);
  await expect(toc.getByRole('button')).toHaveCount(2);
  await expect(page.locator('.n-tree-row.on')).toContainText('(copia)');
  await page.setViewportSize(phone); await noSideScroll(page); await shot(page, 'toc-celular');
});

test('n-b) page templates', async ({ context, page }) => {
  const name = `Minuta ${uniq()}`;
  const { page: tpl, db } = await createPageWithDb(context, name, ['Acuerdo']);
  await open(page, tpl.id);
  await more(page).click(); await page.getByRole('menuitemcheckbox', { name: 'Usar como plantilla' }).click();
  await expect(page.locator('.n-toast')).toContainText('plantilla');
  await page.getByRole('button', { name: 'Nueva página' }).click();
  await expect(page.getByLabel('Título de la página')).toHaveValue('');
  await page.getByLabel('Título de la página').fill('Lunes');
  await shot(page, 'plantillas');
  await page.getByTestId('templates').getByRole('button', { name }).click();
  await expect(page.getByTestId('database').locator('[data-row]')).toHaveCount(1);
  await expect(page.getByLabel('Título de la página')).toHaveValue('Lunes');
  await expect(page.getByTestId('templates')).toHaveCount(0);
  const id = page.url().split('/p/')[1];
  const got = await apiGet<WikiPage>(context, `/api/pages/${id}`);
  expect((got.content[0].props as { databaseId: string }).databaseId).not.toBe(db.id);
  await page.getByTestId('database').locator('[data-row]').first().getByLabel('Nombre').fill('Solo aquí'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await getDb(context, (got.content[0].props as { databaseId: string }).databaseId)).rows[0].cells[(await getDb(context, db.id)).columns[0].id]).toBe('Solo aquí');
  expect(Object.values((await getDb(context, db.id)).rows[0].cells)).toContain('Acuerdo');
  await apiSend(context, 'DELETE', `/api/pages/${tpl.id}`);
});

const iso = (day: number) => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`; };
test('n-c) calendar: shows, drags, adds, and lists the day on a phone', async ({ context, page }) => {
  const { page: p, db, rows, titleCol } = await createPageWithDb(context, `Calendario ${uniq()}`, ['Junta', 'Sin día']);
  await setDb(context, db.id, { columns: [...db.columns, { id: 'fe', name: 'Entrega', type: 'date' }] });
  await apiSend(context, 'PATCH', `/api/rows/${rows[0].id}`, { version: 1, cells: { fe: iso(10) } });
  await open(page, p.id);
  await page.getByRole('button', { name: 'Agregar vista' }).click(); await page.getByRole('button', { name: /Calendario$/ }).click();
  const cal = page.getByTestId('calendar'), day = (n: number) => cal.locator(`[data-day="${iso(n)}"]`);
  await expect(day(10)).toContainText('Junta');
  await cal.getByRole('button', { name: 'Sin fecha (1)' }).click();
  await cal.scrollIntoViewIfNeeded();
  const drag = async (from: string, to: number) => {
    const a = (await cal.locator('.n-cal-item', { hasText: from }).boundingBox())!, b = (await day(to).boundingBox())!;
    await page.mouse.move(a.x + 20, a.y + 8); await page.mouse.down(); await page.mouse.move(b.x + 30, b.y + 50, { steps: 8 }); await page.mouse.up();
  };
  await drag('Junta', 12);
  await expect(day(12)).toContainText('Junta'); await expect(day(10)).not.toContainText('Junta');
  await drag('Sin día', 11);
  await expect(day(11)).toContainText('Sin día');
  await expect.poll(async () => (await getDb(context, db.id)).rows.map((r) => r.cells.fe)).toEqual([iso(12), iso(11)]);
  await day(12).hover(); await day(12).getByRole('button', { name: /^Agregar el/ }).click();
  await page.getByLabel('Título de la fila').fill('Nueva cita');
  await page.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await expect(day(12)).toContainText('Nueva cita');
  await expect.poll(async () => { const r = (await getDb(context, db.id)).rows.find((x) => x.cells[titleCol.id] === 'Nueva cita'); return r?.cells.fe; }).toBe(iso(12));
  await shot(page, 'calendario');
  const title = cal.locator('.n-cal-head b'), now = (await title.textContent())!;
  await cal.getByRole('button', { name: 'Mes siguiente' }).click(); await expect(title).not.toHaveText(now);
  await cal.getByRole('button', { name: 'Hoy' }).click(); await expect(title).toHaveText(now);

  await page.setViewportSize(phone);
  await day(12).locator('.n-cal-pick').click();
  await expect(page.getByTestId('calendar-day').locator('.n-cal-item')).toHaveText([/Junta/, /Nueva cita/]);
  await noSideScroll(page); await shot(page, 'calendario-celular');
});

test('n-d) totals follow the filter and are saved', async ({ context, page }) => {
  const { page: p, db, titleCol } = await createPageWithDb(context, `Totales ${uniq()}`);
  await setDb(context, db.id, { columns: [...db.columns, { id: 'm', name: 'Monto', type: 'number' }] });
  for (const [t, m] of [['a', 100], ['b', 250.5], ['c', null]] as const) await apiSend(context, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: t, m } });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  await grid.locator('.n-table').hover();
  await grid.getByRole('button', { name: 'Calcular Monto' }).click(); await page.getByRole('button', { name: 'Suma', exact: true }).click();
  await expect(grid.getByRole('button', { name: 'Calcular Monto' })).toHaveText('Suma 350.5');
  await grid.getByRole('button', { name: 'Calcular Nombre' }).click(); await page.getByRole('button', { name: 'Contar todo' }).click();
  await expect.poll(async () => (await getDb(context, db.id)).views[0].calc).toEqual({ m: 'sum', [titleCol.id]: 'count' });
  await setDb(context, db.id, { views: [{ ...(await getDb(context, db.id)).views[0], filter: [{ columnId: titleCol.id, op: 'is', value: 'a' }] }] });
  await page.reload();
  await expect(grid.getByRole('button', { name: 'Calcular Monto' })).toHaveText('Suma 100');
  await shot(page, 'totales');
  // deleting the property takes its total with it
  await grid.getByRole('button', { name: 'Propiedad Monto' }).click(); await page.getByRole('button', { name: 'Eliminar propiedad' }).click();
  await expect.poll(async () => (await getDb(context, db.id)).views[0].calc).toEqual({ [titleCol.id]: 'count' });
});

test('n-e) CSV: preview, import, undo, export', async ({ context, page }) => {
  const { page: p, db } = await createPageWithDb(context, `CSV ${uniq()}`, ['Ya estaba']);
  await setDb(context, db.id, { columns: [...db.columns, { id: 'm', name: 'Monto', type: 'number' }, { id: 's', name: 'Área', type: 'select', options: [] }] });
  await open(page, p.id);
  const grid = page.getByTestId('database');
  const load = () => page.getByTestId('csv-file').setInputFiles({ name: 'datos.csv', mimeType: 'text/csv', buffer: Buffer.from('Nombre;Monto;area;Nota\r\nUno;"1,200.50";Ventas;"dos\nlíneas"\r\nDos;x;Legal;=1+1\r\n') });
  await load();
  const pop = page.locator('.n-csv');
  await expect(pop).toContainText('Importar 2 filas'); await expect(pop).toContainText('Nota'); await expect(pop).toContainText('1 valor no corresponde');
  await shot(page, 'csv');
  await pop.getByRole('button', { name: 'Importar', exact: true }).click();
  await expect(grid.locator('[data-row]')).toHaveCount(3);
  const d = await getDb(context, db.id), nota = d.columns.find((c) => c.name === 'Nota')!, area = d.columns.find((c) => c.id === 's')!;
  expect(d.rows[1].cells.m).toBe(1200.5); expect(d.rows[1].cells[nota.id]).toBe('dos\nlíneas'); expect(d.rows[2].cells.m ?? null).toBe(null);
  expect(area.options!.map((o) => o.value)).toEqual(['Ventas', 'Legal']); expect(d.rows[1].cells.s).toBe(area.options![0].id);
  await grid.getByRole('button', { name: 'Importar o exportar' }).click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Exportar esta vista a CSV' }).click()]);
  const out = Buffer.concat(await (await dl.createReadStream()).toArray()).toString('utf8');
  expect(out).toBe('\uFEFFNombre,Monto,Área,Nota\r\nYa estaba,,,\r\nUno,1200.5,Ventas,"dos\nlíneas"\r\nDos,,Legal,\'=1+1');
  await page.locator('.n-toast-btn', { hasText: 'Deshacer' }).click();
  await expect(grid.locator('[data-row]')).toHaveCount(1);
});

test('n-f) row templates: create, use, make default, delete', async ({ context, page }) => {
  const { page: p, db, titleCol } = await createPageWithDb(context, `Plantillas de fila ${uniq()}`, ['Normal']);
  await open(page, p.id);
  const grid = page.getByTestId('database'), menu = () => grid.getByRole('button', { name: 'Plantillas', exact: true });
  await menu().click(); await page.getByRole('button', { name: '＋ Nueva plantilla' }).click();
  const peek = page.getByTestId('peek');
  await expect(peek).toContainText('Estás editando una plantilla');
  await peek.getByLabel('Título de la fila').fill('Reporte de error');
  await peek.locator('.bn-editor').click(); await page.keyboard.type('Pasos para repetirlo');
  await shot(page, 'plantilla-fila');
  await peek.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await expect(grid.locator('[data-row]')).toHaveCount(1);
  await expect.poll(async () => JSON.stringify((await getDb(context, db.id)).templates[0]?.content)).toContain('Pasos para repetirlo');
  await menu().click(); await page.getByRole('button', { name: /^Reporte de error/ }).click();
  await expect(peek.getByLabel('Título de la fila')).toHaveValue('Reporte de error'); await expect(peek).toContainText('Pasos para repetirlo');
  await expect(peek).not.toContainText('Estás editando una plantilla');
  await peek.getByLabel('Título de la fila').fill('Falla 1');
  await peek.getByRole('button', { name: 'Cerrar vista rápida' }).click();
  await menu().click(); await page.getByRole('button', { name: 'Usar siempre Reporte de error', exact: true }).click(); await shot(page, 'plantillas-menu'); await page.keyboard.press('Escape');
  await grid.getByRole('button', { name: '＋ Nuevo' }).click();
  await expect.poll(async () => (await getDb(context, db.id)).rows.map((r) => r.cells[titleCol.id])).toEqual(['Normal', 'Falla 1', 'Reporte de error']);
  page.on('dialog', (d) => void d.accept());
  await menu().click(); await page.getByRole('button', { name: 'Eliminar plantilla Reporte de error' }).click();
  await expect.poll(async () => { const d = await getDb(context, db.id); return [d.templates.length, d.defaultTemplate, d.rows.length]; }).toEqual([0, null, 3]);
});

test('n-g) linked view: same rows, its own views; no access shows nothing', async ({ context, page, browser }) => {
  const { page: src, db, rows, titleCol } = await createPageWithDb(context, `Origen ${uniq()}`, ['Alfa', 'Beta']);
  await setDb(context, db.id, { title: `Base ${src.title}` });
  const p = await createPage(context, `Enlazada ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await page.locator('.bn-editor .bn-inline-content').first().click();
  await slash(page, 'enlazada', 'Vista enlazada');
  await page.getByLabel('Buscar una base de datos').fill(src.title); await page.getByTestId('linked-pick').getByRole('button', { name: `Base ${src.title}` }).click();
  const grid = page.getByTestId('database');
  await expect(grid.locator('[data-row]')).toHaveCount(2);
  await grid.getByRole('button', { name: 'Filtro' }).click(); await page.getByRole('button', { name: '＋ Agregar filtro' }).click(); await page.getByLabel('Valor').fill('alf'); await page.keyboard.press('Escape');
  await expect(grid.locator('[data-row]')).toHaveCount(1);
  await saved(page);
  await grid.locator('[data-row]').first().getByLabel('Nombre').fill('Alfa 2'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await getDb(context, db.id)).rows[0].cells[titleCol.id]).toBe('Alfa 2');
  const d = await getDb(context, db.id); expect([d.pageId, d.views.length, d.views[0].filter ?? []]).toEqual([src.id, 1, []]); // the original's views are untouched
  const views = JSON.parse(((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.find((b) => (b.type as string) === 'linkedDatabase')!.props as { views: string }).views) as DbView[];
  expect(views[0].filter![0].value).toBe('alf');
  await page.reload(); await expect(grid.locator('[data-row]')).toHaveCount(1); await shot(page, 'enlazada');

  // original and linked view on one page: both stay, both refresh, a row opens once
  await put(context, src, [block('linkedDatabase', { databaseId: db.id, views: '' }), block('database', { databaseId: db.id })]);
  await open(page, src.id);
  await expect(grid).toHaveCount(2); await expect(grid.nth(1).locator('[data-row]')).toHaveCount(2);
  await grid.nth(1).locator(`[data-row="${rows[1].id}"]`).getByLabel('Nombre').fill('Beta 2'); await page.keyboard.press('Enter');
  await expect(grid.nth(0).locator(`[data-row="${rows[1].id}"]`).getByLabel('Nombre')).toHaveValue('Beta 2');
  await grid.nth(1).locator(`[data-row="${rows[1].id}"]`).hover(); await grid.nth(1).getByRole('button', { name: 'Abrir Beta 2' }).click();
  await expect(page.getByTestId('peek')).toHaveCount(1); await page.keyboard.press('Escape');
  expect((await apiGet<WikiPage>(context, `/api/pages/${src.id}`)).content.map((b) => (b.props as { databaseId?: string }).databaseId)).toEqual([db.id, db.id]);

  if (!READER_EMAIL) return;
  await apiSend(context, 'PATCH', `/api/pages/${p.id}`, { version: (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).version, title: 'x' });
  await context.request.put(`/api/pages/${src.id}/access`, { data: { access: { everyone: 'none', grants: [] } }, headers: { origin: new URL(page.url()).origin } });
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'es-MX' }); await login(other, READER_EMAIL);
  const rp = await other.newPage(); await rp.goto(`/p/${p.id}`);
  await expect(rp.getByText('No tienes acceso a esta base de datos')).toBeVisible(); await expect(rp.getByText('Alfa 2')).toHaveCount(0);
  await other.close();
});

test('n-h) embed: a frame for known services, a link for the rest, never a script', async ({ context, page }) => {
  await page.route(/youtube-nocookie|figma|google/, (r) => r.fulfill({ contentType: 'text/html', body: '<body style="background:#123">marco' }));
  const p = await createPage(context, `Insertar ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await page.locator('.bn-editor .bn-inline-content').first().click();
  await slash(page, 'youtube', 'Insertar');
  await page.getByLabel('Enlace para insertar').fill('nada'); await page.getByRole('button', { name: 'Insertar', exact: true }).click();
  await expect(page.getByText('Ese enlace no es válido')).toBeVisible();
  await page.getByLabel('Enlace para insertar').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ'); await page.keyboard.press('Enter');
  await expect(page.locator('.n-embed iframe')).toHaveAttribute('src', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  await expect(page.frameLocator('.n-embed iframe').getByText('marco')).toBeVisible(); // the page's security policy lets it load
  await saved(page); await shot(page, 'insertar');
  await put(context, p, [block('embed', { url: 'https://evil.example/x' }), block('embed', { url: 'javascript:alert(1)' })]);
  await page.reload();
  await expect(page.getByTestId('embed')).toHaveCount(2); await expect(page.locator('.n-embed iframe')).toHaveCount(0);
  await expect(page.locator('.n-embed a').nth(1)).not.toHaveAttribute('href', /.*/);
});

test('n-i) synced block: convert, paste elsewhere, edit from both, stop syncing', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const p = await createPage(context, `Sync A ${uniq()}`, [para('Aviso común'), para('otra línea')]), q = await createPage(context, `Sync B ${uniq()}`, [emptyPara()]);
  await open(page, p.id);
  await page.getByText('Aviso común').hover();
  await page.locator('.bn-side-menu button').last().click(); await page.getByText('Sincronizar bloque').click();
  const sync = page.getByTestId('synced');
  await expect(sync).toContainText('Aviso común'); await saved(page);
  await sync.hover(); await sync.getByRole('button', { name: /Bloque sincronizado/ }).click(); await page.getByRole('button', { name: 'Copiar para pegar en otra página' }).click();
  await expect(page.locator('.n-toast')).toContainText('Copiado');
  await open(page, q.id);
  await page.locator('.bn-editor .bn-inline-content').first().click(); await page.keyboard.press('ControlOrMeta+v');
  await expect(sync).toContainText('Aviso común'); await saved(page);
  const before = (await apiGet<WikiPage>(context, `/api/pages/${q.id}`)).version;
  await sync.getByText('Aviso común').click(); await page.keyboard.type('ZZ'); await page.keyboard.press('Enter'); await page.keyboard.type('segunda ');
  const id = ((await apiGet<WikiPage>(context, `/api/pages/${q.id}`)).content.find((b) => (b.type as string) === 'synced')!.props as { syncId: string }).syncId;
  await expect.poll(async () => JSON.stringify((await apiGet<SyncedBlock>(context, `/api/synced/${id}`)).content)).toMatch(/ZZ.*segunda/);
  // editing inside never writes the page around it
  expect((await apiGet<WikiPage>(context, `/api/pages/${q.id}`)).version).toBe(before);
  await shot(page, 'sincronizado');
  await open(page, p.id);
  await expect(sync).toContainText('ZZ'); await expect(sync).toContainText('segunda');
  await page.getByText('otra línea').click(); await page.keyboard.type('YY'); await saved(page);
  await sync.hover(); await sync.getByRole('button', { name: /Sincronizado en 2 páginas/ }).click(); await page.getByRole('button', { name: 'Dejar de sincronizar aquí' }).click();
  await expect(sync).toHaveCount(0); await expect(page.locator('.bn-editor')).toContainText('ZZ'); await saved(page);
  await page.setViewportSize(phone); await open(page, q.id); await expect(sync).toContainText('segunda'); await noSideScroll(page); await shot(page, 'sincronizado-celular');
  await apiSend(context, 'DELETE', `/api/pages/${p.id}`);
  await page.reload(); await expect(page.getByText('Este bloque sincronizado no está disponible')).toBeVisible();
});

test('n-j) comments: admins see and resolve them; a search without results is counted', async ({ context, page }) => {
  const p = await createPage(context, `Comentada ${uniq()}`), q = `qq${uniq()}`, text = `Está vieja ${q}`;
  await apiSend(context, 'POST', '/api/feedback', { kind: 'page', pageId: p.id, text });
  await page.goto(`/buscar?q=${q}`); await expect(page.getByText('Sin resultados.')).toBeVisible();
  await page.getByRole('button', { name: 'Configuración y miembros' }).click(); await page.getByRole('button', { name: 'Comentarios', exact: true }).click();
  const list = page.getByTestId('comments'), item = list.locator('.n-fb', { hasText: text });
  await expect(item).toContainText(p.title); await expect(list.locator('.n-fb', { hasText: `«${q}»` })).toContainText('Búsqueda sin resultados');
  await shot(page, 'comentarios');
  await item.getByRole('button', { name: 'Resolver' }).click(); await expect(item).toHaveCount(0);
  await list.getByRole('button', { name: /^Ver resueltos/ }).click(); await expect(item).toBeVisible();
  await page.setViewportSize(phone); await shot(page, 'comentarios-celular'); await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Escape');
  await open(page, p.id); await more(page).click(); await page.getByRole('button', { name: 'Comentarios del conector' }).click();
  await page.getByTestId('page-comments').getByRole('button', { name: /^Ver resueltos/ }).click(); await expect(page.getByTestId('page-comments')).toContainText(text);
});

test('n-k) synced block: deleting everything inside or dragging across its edge never removes it', async ({ context, page }) => {
  const { page: p } = await createPageWithDb(context, `Borde ${uniq()}`, ['Fila']);
  const s = await apiSend<SyncedBlock>(context, 'POST', '/api/synced', { pageId: p.id, content: [para('dentro uno'), para('dentro dos')] });
  const v = await put(context, p, [para('fuera'), block('synced', { syncId: s.id }), ...(await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content, para('ultimo')]);
  const outer = async () => (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).version;
  const inner = async () => JSON.stringify((await apiGet<SyncedBlock>(context, `/api/synced/${s.id}`)).content.map((b) => (b.content as { text: string }[]).map((x) => x.text).join('')));
  await open(page, p.id);
  const sync = page.getByTestId('synced'), db = page.getByTestId('database');
  await expect(db.getByRole('textbox', { name: 'Nombre' })).toBeVisible();
  const drag = async (from: Locator, to: Locator, after = true) => { // the editor drops before or after depending on which half of the text the pointer is over
    await from.hover();
    const a = (await page.locator('.bn-side-menu [draggable=true]').boundingBox())!, b = (await to.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2); await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 3, a.y + a.height / 2 + 6, { steps: 3 }); // a big first jump would hide the handle before the drag starts
    await page.mouse.move(b.x + (after ? b.width - 2 : 2), b.y + b.height - 3, { steps: 12 }); await page.waitForTimeout(200); await page.mouse.up(); await page.waitForTimeout(1200);
  };
  const text = (t: string) => page.getByText(t, { exact: true });
  for (const [from, to] of [[text('fuera'), text('dentro uno')], [text('dentro dos'), text('ultimo')], [db.locator('.n-db-title').first(), text('dentro uno')]]) {
    await drag(from, to);
    await expect(page.locator('.n-toast')).toContainText('córtalo y pégalo');
    await page.reload(); await expect(db.getByRole('textbox', { name: 'Nombre' })).toBeVisible(); await page.waitForTimeout(300);
    expect([await outer(), await inner()]).toEqual([v.version, '["dentro uno","dentro dos"]']);
  }
  await drag(text('dentro uno'), text('dentro dos')); // inside the block, dragging works
  await expect.poll(inner).toBe('["dentro dos","dentro uno"]');
  await sync.getByText('dentro uno').hover(); await page.locator('.bn-side-menu [draggable=true]').click(); await page.getByRole('menuitem', { name: 'Duplicar' }).click(); // the handle acts on the line inside, not on the whole block
  await expect.poll(inner).toBe('["dentro dos","dentro uno","dentro uno"]');
  await sync.getByText('dentro uno').last().hover(); await page.locator('.bn-side-menu [draggable=true]').click(); await page.getByRole('menuitem', { name: 'Eliminar' }).click();
  await expect.poll(inner).toBe('["dentro dos","dentro uno"]');
  await sync.getByText('dentro dos').click({ position: { x: 1, y: 12 } });
  expect(await page.evaluate(() => getSelection()!.anchorOffset)).toBe(0);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  await expect.poll(inner).toBe('["dentro dos","dentro uno"]');
  for (let i = 0; i < 3; i++) { await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); }
  await page.keyboard.type('fin');
  await expect.poll(inner).toBe('["fin"]');
  expect(await outer()).toBe(v.version);
  await drag(text('ultimo'), text('fuera')); // and so does dragging in the page around it
  await expect.poll(async () => (await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.slice(0, 3).map((b) => b.type as string)).toEqual(['paragraph', 'paragraph', 'synced']);
});

test('n-l) in a narrow window the block menu opens over the sidebar, on the page and in a synced block', async ({ context, page }) => {
  const p = await createPage(context, `Menú ${uniq()}`);
  const s = await apiSend<SyncedBlock>(context, 'POST', '/api/synced', { pageId: p.id, content: [para('adentro')] });
  await put(context, p, [para('afuera'), block('synced', { syncId: s.id })]);
  await page.setViewportSize({ width: 1000, height: 640 }); await open(page, p.id);
  for (const t of ['afuera', 'adentro']) {
    const handle = page.locator('.bn-side-menu [draggable=true]');
    await page.getByText(t, { exact: true }).hover(); await expect(handle).toHaveCount(1); await handle.click();
    const item = page.getByRole('menuitem', { name: 'Eliminar' }); await expect(item).toBeVisible(); await page.waitForTimeout(400);
    expect(await item.evaluate((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && e.contains(document.elementFromPoint(r.left + 4, r.top + r.height / 2)); })).toBe(true);
    await shot(page, `menu-${t}`);
    await page.keyboard.press('Escape'); await expect(item).toHaveCount(0);
  }
});

test('n-m) a page that starts with a contents block never has it selected after using a block menu', async ({ context, page }) => {
  const p = await createPage(context, `Inicio ${uniq()}`); await put(context, p, [block('toc'), heading('Uno'), para('linea')]);
  await open(page, p.id);
  await page.getByText('linea', { exact: true }).hover(); await page.locator('.bn-side-menu [draggable=true]').click(); await page.getByRole('menuitem', { name: 'Sincronizar bloque' }).click();
  await expect(page.getByTestId('synced')).toContainText('linea'); await saved(page);
  await expect(page.locator('.ProseMirror-selectednode')).toHaveCount(0);
  await page.keyboard.press('Backspace'); await page.waitForTimeout(1200);
  expect((await apiGet<WikiPage>(context, `/api/pages/${p.id}`)).content.map((b) => b.type as string)).toContain('toc');
});

test('n-n) with the cursor in a line off screen, a calendar card still lands on the day it is dropped on', async ({ context, page }) => {
  const { page: p, db, rows } = await createPageWithDb(context, `Salto ${uniq()}`, ['Junta']);
  await setDb(context, db.id, { columns: [...db.columns, { id: 'fe', name: 'Entrega', type: 'date' }], views: [{ id: 'c', name: 'Mes', type: 'calendar', dateBy: 'fe' }] });
  await apiSend(context, 'PATCH', `/api/rows/${rows[0].id}`, { version: 1, cells: { fe: iso(10) } });
  await page.setViewportSize({ width: 1280, height: 720 }); await open(page, p.id);
  const day = (n: number) => page.locator(`[data-day="${iso(n)}"]`); await expect(day(10)).toContainText('Junta');
  await page.locator('.bn-editor .bn-inline-content').last().click(); await page.evaluate(() => scrollTo(0, 200));
  const a = (await page.locator('.n-cal-item').first().boundingBox())!, b = (await day(12).boundingBox())!;
  await page.mouse.move(a.x + 20, a.y + 8); await page.mouse.down(); await page.waitForTimeout(150);
  expect(await page.evaluate(() => scrollY)).toBe(200);
  await page.mouse.move(b.x + 30, b.y + 50, { steps: 8 }); await page.mouse.up();
  await expect(day(12)).toContainText('Junta');
});
