import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';
import { reindexSearch } from '../src/db/migrate.ts';

const TOKEN = 'service-token-service-token-service-token';
let t: Ctx, ed: string, admin: string, reader: string;
before(async () => {
  t = await setup({ mcpServiceToken: TOKEN });
  ed = await t.login('ed@example.com'); admin = await t.login('admin@example.com'); reader = await t.login('ana@example.com');
});
after(() => t.close());

const call = (m: string, p: string, cookie: string, body?: unknown) => t.call(m, p, { cookie, body });
const ok = async (m: string, p: string, cookie: string, body?: unknown) => { const r = await call(m, p, cookie, body); assert.equal(r.status, 200, `${m} ${p} ${JSON.stringify(r.body)}`); return r.body; };
const para = (text: string) => ({ id: text, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const block = (type: string, props: object) => ({ id: type + JSON.stringify(props).length, type, props, children: [] });
const mk = (title: string, parentId: string | null = null, c = ed) => ok('POST', '/api/pages', c, { parentId, title });
const write = async (id: string, content: unknown[], c = ed) => ok('PATCH', `/api/pages/${id}`, c, { version: (await ok('GET', `/api/pages/${id}`, c)).version, content });
const restrict = async (id: string, who: string) => {
  const r = await call('PUT', `/api/pages/${id}/access`, admin, { access: { everyone: 'none', grants: [{ type: 'user', id: who, level: 'full' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const search = async (q: string, c = ed) => (await ok('GET', `/api/search?q=${encodeURIComponent(q)}`, c)).map((h: any) => h.id);

describe('duplicate and templates', () => {
  test('copies subpages, databases, relations and links; hidden subpages stay out', async () => {
    const root = await mk('Raíz'), kid = await mk('Hija', root.id), secret = await mk('Secreta', root.id, admin);
    const db = await ok('POST', '/api/databases', ed, { pageId: kid.id });
    const col = db.columns[0].id;
    const d2 = await ok('PATCH', `/api/databases/${db.id}`, ed, { version: db.version, columns: [...db.columns, { id: 'rel', name: 'Rel', type: 'relation', relationDb: db.id }] });
    const a = await ok('POST', `/api/databases/${d2.id}/rows`, ed, { cells: { [col]: 'A' } });
    await ok('POST', `/api/databases/${d2.id}/rows`, ed, { cells: { [col]: 'B', rel: [a.id] } });
    await write(kid.id, [block('database', { databaseId: db.id })]);
    await write(root.id, [{ ...para('x'), content: [{ type: 'pageMention', props: { pageId: kid.id } }, { type: 'pageMention', props: { pageId: secret.id } }] }]);
    await restrict(secret.id, 'admin@example.com');

    const copy = await ok('POST', `/api/pages/${root.id}/duplicate`, ed);
    assert.equal(copy.title, 'Raíz (copia)');
    const tree = await ok('GET', '/api/tree', admin);
    const find = (ns: any[]): any => { for (const n of ns) { const h = n.id === copy.id ? n : find(n.children ?? []); if (h) return h; } };
    const kids = find(tree)?.children ?? [];
    assert.deepEqual(kids.map((k: any) => k.title), ['Hija']);
    assert.deepEqual(copy.content[0].content.map((x: any) => x.props.pageId), [kids[0].id, secret.id]);
    const k = await ok('GET', `/api/pages/${kids[0].id}`, ed);
    const nd = await ok('GET', `/api/databases/${k.content[0].props.databaseId}`, ed);
    assert.notEqual(nd.id, db.id);
    assert.equal(nd.pageId, k.id);
    assert.equal(nd.columns.find((c: any) => c.id === 'rel').relationDb, nd.id);
    assert.deepEqual(nd.rows[1].cells.rel, [nd.rows[0].id]);
    assert.equal((await ok('GET', `/api/databases/${db.id}`, ed)).rows.length, 2);
    assert.equal((await call('POST', `/api/pages/${root.id}/duplicate`, reader)).status, 403);
  });

  test('a copy keeps the access of the original', async () => {
    const p = await mk('Restringida', null, admin);
    await restrict(p.id, 'admin@example.com');
    const c = await ok('POST', `/api/pages/${p.id}/duplicate`, admin);
    assert.equal((await call('GET', `/api/pages/${c.id}`, ed)).status, 404);
  });

  test('page template: options do not change the version; only an empty page takes it, and keeps its own access', async () => {
    const tpl = await mk('Minuta');
    await write(tpl.id, [para('zztema')]);
    const v = (await ok('GET', `/api/pages/${tpl.id}`, ed)).version;
    const o = await ok('PUT', `/api/pages/${tpl.id}/options`, ed, { template: true, fullWidth: true });
    assert.deepEqual([o.version, o.template, o.fullWidth], [v, true, true]);
    assert.equal((await call('PUT', `/api/pages/${tpl.id}/options`, reader, { template: false })).status, 403);
    assert.ok((await ok('GET', '/api/templates', ed)).some((x: any) => x.id === tpl.id));
    const n = await mk('');
    const r = await ok('POST', `/api/pages/${n.id}/apply-template`, ed, { templateId: tpl.id });
    assert.deepEqual([r.title, r.template, r.fullWidth, r.content[0].content[0].text], ['Minuta', undefined, true, 'zztema']);
    assert.equal((await call('POST', `/api/pages/${n.id}/apply-template`, ed, { templateId: tpl.id })).status, 400);
    const e = await mk('Vacía');
    assert.equal((await call('POST', `/api/pages/${e.id}/apply-template`, ed, { templateId: n.id })).status, 400);
    await restrict(tpl.id, 'admin@example.com');
    assert.ok(!(await ok('GET', '/api/templates', ed)).some((x: any) => x.id === tpl.id));
    assert.equal((await call('POST', `/api/pages/${e.id}/apply-template`, ed, { templateId: tpl.id })).status, 404);
  });

  test('row template: not listed nor searched; its body and databases are copied; chosen cells win', async () => {
    const p = await mk('Tareas');
    const d = await ok('POST', '/api/databases', ed, { pageId: p.id });
    const inner = await ok('POST', '/api/databases', ed, { pageId: p.id });
    const col = d.columns[0].id;
    const tpl = await ok('POST', `/api/databases/${d.id}/rows`, ed, { template: true, cells: { [col]: 'zzplantilla' } });
    await ok('PATCH', `/api/rows/${tpl.id}`, ed, { version: tpl.version, icon: '🐞', content: [para('pasos'), block('database', { databaseId: inner.id })] });
    let g = await ok('GET', `/api/databases/${d.id}`, ed);
    assert.deepEqual([g.rows.length, g.templates.length], [0, 1]);
    assert.deepEqual(await search('zzplantilla'), []);
    const r = await ok('POST', `/api/databases/${d.id}/rows`, ed, { templateId: tpl.id, cells: { [col]: 'Mía' } });
    assert.deepEqual([r.cells[col], r.icon], ['Mía', '🐞']);
    const full = (await ok('GET', `/api/databases/${d.id}`, ed)).rows[0];
    assert.equal(full.content[0].content[0].text, 'pasos');
    assert.notEqual(full.content[1].props.databaseId, inner.id);
    g = await ok('PATCH', `/api/databases/${d.id}`, ed, { version: g.version, defaultTemplate: tpl.id });
    assert.equal(g.defaultTemplate, tpl.id);
    await write(p.id, [block('database', { databaseId: d.id })]);
    const cp = await ok('POST', `/api/pages/${p.id}/duplicate`, ed);
    const cd = await ok('GET', `/api/databases/${cp.content[0].props.databaseId}`, ed);
    assert.equal(cd.defaultTemplate, cd.templates[0].id);
    await ok('DELETE', `/api/rows/${tpl.id}`, ed);
    assert.equal((await ok('GET', `/api/databases/${d.id}`, ed)).defaultTemplate, null);
    assert.equal((await call('POST', `/api/databases/${d.id}/rows`, ed, { templateId: tpl.id })).status, 404);
  });
});

test('calendar views, totals and bulk rows', async () => {
  const p = await mk('CSV');
  const d = await ok('POST', '/api/databases', ed, { pageId: p.id });
  const col = d.columns[0].id;
  const views = [{ ...d.views[0], calc: { [col]: 'filled' } }, { id: 'c', name: 'Mes', type: 'calendar', dateBy: 'x' }];
  const r = await ok('PATCH', `/api/databases/${d.id}`, ed, { version: d.version, views });
  assert.deepEqual([r.views[0].calc, r.views[1].dateBy], [{ [col]: 'filled' }, 'x']);
  const { ids } = await ok('POST', `/api/databases/${d.id}/rows/bulk`, ed, { rows: [{ [col]: 'uno' }, { [col]: 'dos' }, { [col]: 'tres' }] });
  assert.deepEqual((await ok('GET', `/api/databases/${d.id}`, ed)).rows.map((x: any) => x.cells[col]), ['uno', 'dos', 'tres']);
  // all or nothing
  assert.equal((await call('POST', `/api/databases/${d.id}/rows/bulk`, ed, { rows: [{ [col]: 'ok' }, { [col]: 5 }] })).status, 400);
  assert.equal((await ok('GET', `/api/databases/${d.id}`, ed)).rows.length, 3);
  for (const x of ['bulk', 'delete']) assert.equal((await call('POST', `/api/databases/${d.id}/rows/${x}`, reader, x === 'bulk' ? { rows: [{}] } : { ids })).status, 403);
  await ok('POST', `/api/databases/${d.id}/rows/delete`, ed, { ids });
  assert.equal((await ok('GET', `/api/databases/${d.id}`, ed)).rows.length, 0);
});

test('synced block: follows the page where it was made', async () => {
  const p = await mk('Origen'), q = await mk('Otra');
  const s = await ok('POST', '/api/synced', ed, { pageId: p.id, content: [para('zzaviso')] });
  await write(p.id, [block('synced', { syncId: s.id })]); await write(q.id, [block('synced', { syncId: s.id })]);
  assert.deepEqual((await ok('GET', `/api/synced/${s.id}`, ed)).pages.map((x: any) => x.title).sort(), ['Origen', 'Otra']);
  assert.deepEqual(await search('zzaviso'), [p.id]); // only on the page that owns it
  assert.equal((await ok('GET', `/api/synced/${s.id}`, reader)).readOnly, true);
  assert.equal((await call('PATCH', `/api/synced/${s.id}`, reader, { version: 1, content: [] })).status, 403);
  const n = await ok('PATCH', `/api/synced/${s.id}`, ed, { version: 1, content: [para('zznuevo')] });
  assert.equal(n.version, 2);
  const c = await call('PATCH', `/api/synced/${s.id}`, ed, { version: 1, content: [] });
  assert.deepEqual([c.status, c.body.current?.version ?? c.body.error?.current?.version], [409, 2]);
  assert.deepEqual([await search('zzaviso'), await search('zznuevo')], [[], [p.id]]);
  await t.pool.query("delete from app_meta where key = 'search_version'"); await reindexSearch(t.pool);
  assert.deepEqual(await search('zznuevo'), [p.id]);
  for (const bad of [block('synced', { syncId: s.id }), { ...para('t'), children: [block('database', { databaseId: 'x' })] }]) assert.equal((await call('PATCH', `/api/synced/${s.id}`, ed, { version: 2, content: [bad] })).status, 400);
  await restrict(q.id, 'admin@example.com'); // the list of pages never names one the person cannot see
  assert.deepEqual((await ok('GET', `/api/synced/${s.id}`, ed)).pages.map((x: any) => x.title), ['Origen']);
  await restrict(p.id, 'admin@example.com');
  assert.equal((await call('GET', `/api/synced/${s.id}`, ed)).status, 404);
  assert.equal((await call('PATCH', `/api/synced/${s.id}`, ed, { version: 2, content: [] })).status, 404);
  await ok('DELETE', `/api/pages/${p.id}`, admin);
  assert.equal((await call('GET', `/api/synced/${s.id}`, admin)).status, 404);
});

test('comments: anyone who sees the page sends, editors of the page and admins read and resolve', async () => {
  const p = await mk('Comentada'), hidden = await mk('Oculta', null, admin);
  await restrict(hidden.id, 'admin@example.com');
  await ok('POST', '/api/feedback', reader, { kind: 'page', pageId: p.id, text: 'Está vieja' });
  await ok('POST', '/api/feedback', reader, { kind: 'connector', tool: 'buscar', text: 'No encontró nada' });
  assert.equal((await call('POST', '/api/feedback', reader, { kind: 'page', text: 'sin página' })).status, 400);
  assert.equal((await call('POST', '/api/feedback', reader, { kind: 'page', pageId: hidden.id, text: 'x' })).status, 404);
  assert.equal((await call('GET', '/api/feedback', ed)).status, 403);
  assert.equal((await call('GET', `/api/feedback?pageId=${p.id}`, reader)).status, 403);
  const [f] = await ok('GET', `/api/feedback?pageId=${p.id}`, ed);
  assert.deepEqual([f.text, f.by, f.page.title], ['Está vieja', 'ana@example.com', 'Comentada']);
  const all = await ok('GET', '/api/feedback', admin);
  const conn = all.find((x: any) => x.kind === 'connector');
  assert.equal((await call('PATCH', `/api/feedback/${conn.id}`, ed, { resolved: true })).status, 403);
  assert.equal((await call('PATCH', `/api/feedback/${f.id}`, reader, { resolved: true })).status, 403);
  await ok('PATCH', `/api/feedback/${f.id}`, ed, { resolved: true });
  assert.equal((await ok('GET', `/api/feedback?pageId=${p.id}`, ed))[0].resolved.by, 'ed@example.com');
  for (let i = 0; i < 18; i++) await ok('POST', '/api/feedback', reader, { kind: 'connector', text: 'n' + i });
  assert.equal((await call('POST', '/api/feedback', reader, { kind: 'connector', text: 'de más' })).status, 429);
});

test('searches without results are counted once per text, without who searched', async () => {
  const empties = async () => (await ok('GET', '/api/feedback', admin)).filter((x: any) => x.kind === 'search');
  await ok('GET', '/api/search?q=qqnada', reader);
  assert.equal((await empties()).length, 0); // typing in the search box does not count
  await ok('GET', '/api/search?q=qqnada&done=1', reader);
  const r = await fetch(`${t.base}/api/search?q=QQn%C3%A1da`, { headers: { authorization: `Bearer ${TOKEN}`, 'x-acting-user': 'ana@example.com' } });
  assert.equal(r.status, 200);
  const [e] = await empties();
  assert.deepEqual([e.text, e.times, e.by], ['qqnada', 2, null]);
});
