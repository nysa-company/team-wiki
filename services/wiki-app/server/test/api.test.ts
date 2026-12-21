import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';

let t: Ctx;
let ed: string; // editor cookie
let viewer: string; // signed in, not an editor

before(async () => {
  t = await setup();
  ed = await t.login('ed@example.com');
  viewer = await t.login('viewer@example.com');
});
after(() => t.close());

const mk = async (title: string, parentId: string | null = null, extra: object = {}) => (await t.call('POST', '/api/pages', { cookie: ed, body: { parentId, title, ...extra } })).body;

describe('auth', () => {
  test('no session: /api is 401 JSON, app routes redirect to login', async () => {
    const a = await t.call('GET', '/api/tree');
    assert.equal(a.status, 401);
    assert.equal(a.body.error, 'unauthorized');
    const b = await t.call('GET', '/p/abc?x=1');
    assert.equal(b.status, 302);
    assert.equal(b.headers.get('location'), '/auth/login?next=' + encodeURIComponent('/p/abc?x=1'));
  });
  test('dev login refuses other domains and the deny list; healthz is open', async () => {
    for (const e of ['x@gmail.com', 'bad@example.com', 'x@example.com.evil.com']) {
      const r = await t.call('GET', `/auth/dev?email=${encodeURIComponent(e)}`);
      assert.equal(r.status, 403, e);
      assert.equal(r.headers.getSetCookie().length, 0);
    }
    const h = await t.call('GET', '/healthz');
    assert.deepEqual([h.status, h.body], [200, { ok: true }]);
  });
  test('dev login is not mounted when disabled; open redirect is neutralised', async () => {
    const off = await setup({ authDevLogin: false });
    try { assert.equal((await off.call('GET', '/auth/dev?email=ed@example.com')).status, 302); } finally { await off.close(); } // falls to the app-route redirect: no cookie
    const r = await t.call('GET', '/auth/dev?email=ed@example.com&next=//evil.com');
    assert.equal(r.headers.get('location'), '/');
  });
  test('signed-in: app routes serve index.html (no-store), assets are immutable, security headers', async () => {
    const r = await t.call('GET', '/p/abc', { cookie: viewer });
    assert.equal(r.status, 200);
    assert.match(r.bytes.toString(), /<title>app<\/title>/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const a = await t.call('GET', '/assets/a.js');
    assert.equal(a.status, 200);
    assert.match(a.headers.get('cache-control')!, /max-age=31536000/);
    assert.equal((await t.call('GET', '/assets/nope.js')).status, 404);
  });
  test('a session cookie with a bad signature is not a session', async () => {
    assert.equal((await t.call('GET', '/api/me', { cookie: ed.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) })).status, 401);
  });
});

describe('editor allowlist and Origin', () => {
  test('non-editor: GETs work, every write is 403', async () => {
    const p = await mk('Para leer');
    const me = await t.call('GET', '/api/me', { cookie: viewer });
    assert.deepEqual([me.body.email, me.body.canEdit], ['viewer@example.com', false]);
    assert.equal((await t.call('GET', `/api/pages/${p.id}`, { cookie: viewer })).body.readOnly, true);
    assert.equal((await t.call('GET', '/api/tree', { cookie: viewer })).status, 200);
    // every write path, on things that exist (a missing id is 404 for everyone)
    assert.equal((await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: 1, title: 'Para leer' } })).status, 200); // a version to restore
    const db = (await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: p.id } })).body.id;
    const row = (await t.call('POST', `/api/databases/${db}/rows`, { cookie: ed, body: {} })).body.id;
    const gone = (await t.call('POST', `/api/databases/${db}/rows`, { cookie: ed, body: {} })).body.id;
    await t.call('DELETE', `/api/rows/${gone}`, { cookie: ed });
    const writes: [string, string, object | undefined][] = [
      ['POST', '/api/pages', { parentId: null }], ['POST', '/api/pages', { parentId: p.id }], ['PATCH', `/api/pages/${p.id}`, { version: 1, title: 'x' }],
      ['POST', `/api/pages/${p.id}/move`, { parentId: null }], ['DELETE', `/api/pages/${p.id}`, undefined],
      ['POST', `/api/pages/${p.id}/restore-version`, { version: 1, n: 1 }], ['PUT', `/api/pages/${p.id}/access`, { access: null }],
      ['POST', '/api/databases', { pageId: p.id }], ['POST', `/api/databases/${db}/duplicate`, { pageId: p.id }], ['PATCH', `/api/databases/${db}`, { version: 1 }],
      ['POST', `/api/databases/${db}/rows`, {}], ['PATCH', `/api/rows/${row}`, { version: 1 }],
      ['POST', `/api/rows/${row}/move`, { afterId: null }], ['DELETE', `/api/rows/${row}`, undefined], ['POST', `/api/rows/${gone}/restore`, undefined],
      ['PUT', '/api/access/default', { everyone: 'edit', grants: [] }], ['POST', '/api/groups', { name: 'x' }], ['PATCH', '/api/groups/editores', { members: [] }],
      ['DELETE', '/api/groups/editores', undefined], ['PUT', '/api/members/viewer@example.com', { role: 'admin' }],
    ];
    for (const [m, path, body] of writes) assert.equal((await t.call(m, path, { cookie: viewer, body })).status, 403, `${m} ${path}`);
    assert.equal((await t.call('POST', '/api/files', { cookie: viewer, raw: Buffer.from('x'), type: 'image/png' })).status, 403);
    assert.equal((await t.call('POST', `/api/files?pageId=${p.id}`, { cookie: viewer, raw: Buffer.from('x'), type: 'image/png' })).status, 403);
    assert.equal((await t.call('GET', `/api/pages/${p.id}`, { cookie: ed })).body.version, 2); // nothing changed
  });
  test('writes need Origin = PUBLIC_URL origin', async () => {
    for (const origin of ['http://evil.test', null]) {
      const r = await t.call('POST', '/api/pages', { cookie: ed, body: { parentId: null }, origin });
      assert.equal(r.status, 403);
    }
    assert.equal((await t.call('POST', '/api/pages', { cookie: ed, body: { parentId: null } })).status, 200);
  });
  test("EDITOR_EMAILS='*' lets any allowed-domain user write", async () => {
    const all = await setup({ editorAll: true });
    try {
      const c = await all.login('anyone@example.com');
      assert.equal((await all.call('POST', '/api/pages', { cookie: c, body: { parentId: null } })).status, 200);
    } finally { await all.close(); }
  });
});

describe('pages', () => {
  test('create, patch, page_versions row, stale patch is 409 and changes nothing', async () => {
    const p = await mk('Uno', null, { icon: '📄' });
    assert.deepEqual([p.version, p.title, p.icon, p.readOnly, p.content], [1, 'Uno', '📄', false, []]);
    const content = [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'hola', styles: {} }], children: [] }];
    const r = await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: 1, title: 'Dos', content, props: { Estado: 'Vigente' } } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.version, r.body.title, r.body.props.Estado, r.body.updatedBy], [2, 'Dos', 'Vigente', 'ed@example.com']);
    const v = await t.pool.query('select version, title from page_versions where page_id = $1', [p.id]);
    assert.deepEqual(v.rows, [{ version: 1, title: 'Uno' }]);

    const stale = await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: 1, title: 'Perdido' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'conflict');
    assert.deepEqual([stale.body.current.version, stale.body.current.title], [2, 'Dos']);
    const now = await t.call('GET', `/api/pages/${p.id}`, { cookie: ed });
    assert.deepEqual([now.body.version, now.body.title], [2, 'Dos']);
    assert.equal((await t.pool.query('select 1 from page_versions where page_id = $1', [p.id])).rowCount, 1);
  });
  test('rejects malformed content, missing page, oversized body', async () => {
    const p = await mk('X');
    for (const content of [[{ nope: 1 }], 'texto', [1]]) {
      assert.equal((await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: 1, content } })).status, 400);
    }
    assert.equal((await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { title: 'sin versión' } })).status, 400);
    assert.equal((await t.call('GET', '/api/pages/nope', { cookie: ed })).status, 404);
    const big = [{ type: 'paragraph', pad: 'x'.repeat(5.1 * 1024 * 1024) }];
    assert.equal((await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: 1, content: big } })).status, 413);
  });
  test('afterId ordering, move, cycle is 400', async () => {
    const a = await mk('A'), b = await mk('B', a.id), c = await mk('C', a.id), d = await mk('D', a.id, { afterId: b.id });
    const kids = async (id: string) => (await t.call('GET', `/api/pages/${id}`, { cookie: ed })).body.children.map((x: any) => x.title);
    assert.deepEqual(await kids(a.id), ['B', 'D', 'C']);
    assert.equal((await t.call('POST', `/api/pages/${c.id}/move`, { cookie: ed, body: { parentId: a.id, afterId: null } })).status, 200);
    assert.deepEqual(await kids(a.id), ['C', 'B', 'D']);
    // cycles
    assert.equal((await t.call('POST', `/api/pages/${a.id}/move`, { cookie: ed, body: { parentId: d.id } })).status, 400);
    assert.equal((await t.call('POST', `/api/pages/${a.id}/move`, { cookie: ed, body: { parentId: a.id } })).status, 400);
    assert.deepEqual(await kids(a.id), ['C', 'B', 'D']);
    // move to root, crumbs follow
    await t.call('POST', `/api/pages/${d.id}/move`, { cookie: ed, body: { parentId: c.id } });
    const moved = (await t.call('GET', `/api/pages/${d.id}`, { cookie: ed })).body;
    assert.deepEqual(moved.crumbs.map((x: any) => x.title), ['A', 'C']);
    assert.equal(moved.parentId, c.id);
    // afterId that is not a sibling
    assert.equal((await t.call('POST', `/api/pages/${d.id}/move`, { cookie: ed, body: { parentId: c.id, afterId: a.id } })).status, 400);
  });
  test('siblings are renumbered when the gap gets too small', async () => {
    const a = await mk('R1'), b = await mk('R2'), c = await mk('R3');
    await t.pool.query('update pages set sort = 5 where id = $1', [a.id]);
    await t.pool.query('update pages set sort = 5 + 1e-10 where id = $1', [b.id]);
    await t.pool.query('update pages set sort = 6 where id = $1', [c.id]);
    const n = await mk('R-new', null, { afterId: a.id });
    const order = (await t.call('GET', '/api/tree', { cookie: ed })).body.map((x: any) => x.title).filter((x: string) => x.startsWith('R'));
    assert.deepEqual(order, ['R1', 'R-new', 'R2', 'R3']);
    assert.ok(n.id);
  });
  test('soft delete hides the whole subtree', async () => {
    const a = await mk('Borrar'), b = await mk('Hija', a.id), c = await mk('Nieta', b.id), keep = await mk('Queda');
    assert.equal((await t.call('DELETE', `/api/pages/${a.id}`, { cookie: ed })).status, 200);
    const tree = JSON.stringify((await t.call('GET', '/api/tree', { cookie: ed })).body);
    assert.ok(!tree.includes(a.id) && !tree.includes(b.id) && !tree.includes(c.id) && tree.includes(keep.id));
    assert.equal((await t.call('GET', `/api/pages/${c.id}`, { cookie: ed })).status, 404);
    assert.equal((await t.pool.query('select 1 from pages where id = any($1) and deleted_at is not null', [[a.id, b.id, c.id]])).rowCount, 3);
  });
  test('locked ancestor: readOnly and all writes below it refused', async () => {
    const a = await mk('Archivo'), b = await mk('Viejo', a.id);
    await t.pool.query('update pages set locked = true where id = $1', [a.id]);
    const got = (await t.call('GET', `/api/pages/${b.id}`, { cookie: ed })).body;
    assert.equal(got.readOnly, true);
    assert.equal((await t.call('PATCH', `/api/pages/${b.id}`, { cookie: ed, body: { version: 1, title: 'x' } })).status, 403);
    assert.equal((await t.call('POST', '/api/pages', { cookie: ed, body: { parentId: a.id } })).status, 403);
    assert.equal((await t.call('DELETE', `/api/pages/${b.id}`, { cookie: ed })).status, 403);
    assert.equal((await t.call('POST', `/api/pages/${b.id}/move`, { cookie: ed, body: { parentId: null } })).status, 403);
    assert.equal((await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: b.id } })).status, 403);
  });
  test('/api/me home page: the chosen page wins over the first root; it falls back when trashed', async () => {
    const adm = await t.login('admin@example.com');
    const p = await mk('Bienvenida');
    const home = async () => (await t.call('GET', '/api/me', { cookie: ed })).body.homePageId;
    assert.notEqual(await home(), p.id);
    assert.equal((await t.call('PUT', '/api/settings', { cookie: ed, body: { homePageId: p.id } })).status, 403);
    assert.equal((await t.call('PUT', '/api/settings', { cookie: adm, body: { homePageId: 'nope' } })).status, 404);
    assert.equal((await t.call('PUT', '/api/settings', { cookie: adm, body: { homePageId: p.id } })).body.homePageId, p.id);
    assert.equal(await home(), p.id);
    assert.equal((await t.call('GET', '/api/me', { cookie: ed })).body.settings.homePageId, null); // ids only for admins
    await t.call('DELETE', `/api/pages/${p.id}`, { cookie: adm });
    assert.ok(await home() && await home() !== p.id);
  });
});

describe('search', () => {
  test('ignores accents and case, title matches first, path and snippet', async () => {
    const root = await mk('Finanzas');
    const body = (s: string) => [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: s, styles: {} }], children: [] }];
    const x = await mk('Notas varias', root.id);
    await t.call('PATCH', `/api/pages/${x.id}`, { cookie: ed, body: { version: 1, content: body('Acta de la reunión de COBRANZA del lunes') } });
    const y = await mk('Política de Cobranza', root.id);
    const r = (await t.call('GET', '/api/search?q=' + encodeURIComponent('politica'), { cookie: ed })).body;
    assert.equal(r[0].id, y.id);
    assert.equal(r[0].path, 'Finanzas');
    const c = (await t.call('GET', '/api/search?q=' + encodeURIComponent('REUNION'), { cookie: ed })).body;
    assert.equal(c.length, 1);
    assert.equal(c[0].id, x.id);
    assert.ok(c[0].snippet.includes('reunión de COBRANZA') && c[0].snippet.length <= 160);
    const both = (await t.call('GET', '/api/search?q=cobranza', { cookie: ed })).body.map((h: any) => h.id);
    assert.deepEqual(both, [y.id, x.id]); // title match first
    const words = (await t.call('GET', '/api/search?q=' + encodeURIComponent('lunes acta'), { cookie: ed })).body; // words in any order
    assert.deepEqual(words.map((h: any) => h.id), [x.id]);
    assert.deepEqual((await t.call('GET', '/api/search?q=' + encodeURIComponent('acta inexistente'), { cookie: ed })).body, []); // every word must match
    assert.deepEqual((await t.call('GET', '/api/search?q=', { cookie: ed })).body, []);
    assert.deepEqual((await t.call('GET', '/api/search?q=' + encodeURIComponent('100%_'), { cookie: ed })).body, []); // LIKE wildcards are literal
  });
});

describe('databases and rows', () => {
  test('create, patch, 409, validation', async () => {
    const p = await mk('Con base');
    const d = (await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: p.id } })).body;
    assert.deepEqual([d.columns.length, d.columns[0].type, d.views.length, d.views[0].type, d.rows, d.version, d.readOnly, d.title], [1, 'title', 1, 'table', [], 1, false, '']);
    const cols = [...d.columns, { id: 'st', name: 'Estado', type: 'select', options: [{ id: 'o1', value: 'Abierto', color: 'blue' }] }];
    const ok = await t.call('PATCH', `/api/databases/${d.id}`, { cookie: ed, body: { version: 1, title: 'Tareas', columns: cols } });
    assert.deepEqual([ok.status, ok.body.version, ok.body.title, ok.body.columns.length], [200, 2, 'Tareas', 2]);
    const stale = await t.call('PATCH', `/api/databases/${d.id}`, { cookie: ed, body: { version: 1, title: 'Otro' } });
    assert.deepEqual([stale.status, stale.body.current.title, stale.body.current.version], [409, 'Tareas', 2]);
    const noTitle = await t.call('PATCH', `/api/databases/${d.id}`, { cookie: ed, body: { version: 2, columns: [{ id: 'a', name: 'a', type: 'text' }] } });
    assert.equal(noTitle.status, 400);
    assert.equal((await t.call('GET', `/api/databases/${d.id}`, { cookie: viewer })).body.readOnly, true);
    assert.equal((await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: 'nope' } })).status, 404);
  });
  test('rows: create, order, partial cell merge, 409, move, delete', async () => {
    const p = await mk('Filas');
    const d = (await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: p.id } })).body;
    const col = d.columns[0].id;
    const r1 = (await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { cells: { [col]: 'uno', n: 1 } } })).body;
    const r2 = (await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { cells: { [col]: 'dos' } } })).body;
    const r3 = (await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { afterId: r1.id, cells: { [col]: 'tres' } } })).body;
    const order = async () => (await t.call('GET', `/api/databases/${d.id}`, { cookie: ed })).body.rows.map((r: any) => r.cells[col]);
    assert.deepEqual(await order(), ['uno', 'tres', 'dos']);

    const p1 = await t.call('PATCH', `/api/rows/${r1.id}`, { cookie: ed, body: { version: 1, cells: { n: 2 }, icon: '✅' } });
    assert.deepEqual([p1.status, p1.body.version, p1.body.cells, p1.body.icon], [200, 2, { [col]: 'uno', n: 2 }, '✅']);
    const stale = await t.call('PATCH', `/api/rows/${r1.id}`, { cookie: ed, body: { version: 1, cells: { n: 99 } } });
    assert.deepEqual([stale.status, stale.body.current.cells.n, stale.body.current.version], [409, 2, 2]);
    assert.equal((await t.call('PATCH', `/api/rows/${r1.id}`, { cookie: ed, body: { version: 2, cells: { bad: { x: 1 } } } })).status, 400);

    await t.call('POST', `/api/rows/${r2.id}/move`, { cookie: ed, body: { afterId: null } });
    assert.deepEqual(await order(), ['dos', 'uno', 'tres']);
    assert.equal((await t.call('DELETE', `/api/rows/${r3.id}`, { cookie: ed })).status, 200);
    assert.deepEqual(await order(), ['dos', 'uno']);
    assert.equal((await t.call('PATCH', `/api/rows/${r3.id}`, { cookie: ed, body: { version: 1 } })).status, 404);
    // restore: back in its place, readers cannot, a live row is not restorable
    assert.equal((await t.call('POST', `/api/rows/${r3.id}/restore`, { cookie: viewer })).status, 403);
    assert.equal((await t.call('POST', `/api/rows/${r1.id}/restore`, { cookie: ed })).status, 404);
    assert.equal((await t.call('POST', `/api/rows/${r3.id}/restore`, { cookie: ed })).status, 200);
    assert.deepEqual(await order(), ['dos', 'uno', 'tres']);
  });
});

describe('duplicate database', () => {
  test('copies title/columns/views/rows (cells + body, order) with new ids; respects permissions and 🔒', async () => {
    const src = await mk('Origen dup');
    const dst = await mk('Destino dup');
    const d = (await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: src.id } })).body;
    const col = d.columns[0].id;
    await t.call('PATCH', `/api/databases/${d.id}`, { cookie: ed, body: { version: 1, title: 'Tareas' } });
    const r1 = (await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { cells: { [col]: 'uno' } } })).body;
    await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { cells: { [col]: 'dos' } } });
    const gone = (await t.call('POST', `/api/databases/${d.id}/rows`, { cookie: ed, body: { cells: { [col]: 'borrada' } } })).body;
    await t.call('DELETE', `/api/rows/${gone.id}`, { cookie: ed });
    const body = [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'cuerpo', styles: {} }], children: [] }];
    await t.call('PATCH', `/api/rows/${r1.id}`, { cookie: ed, body: { version: 1, icon: '✅', content: body } });

    const dup = await t.call('POST', `/api/databases/${d.id}/duplicate`, { cookie: ed, body: { pageId: dst.id } });
    assert.equal(dup.status, 200);
    assert.notEqual(dup.body.id, d.id);
    assert.deepEqual([dup.body.pageId, dup.body.title, dup.body.columns, dup.body.views], [dst.id, 'Tareas', d.columns, d.views]);
    assert.deepEqual(dup.body.rows.map((r: any) => r.cells[col]), ['uno', 'dos']);
    assert.deepEqual([dup.body.rows[0].icon, dup.body.rows[0].content], ['✅', body]);
    assert.ok(dup.body.rows.every((r: any) => r.databaseId === dup.body.id && r.id !== r1.id));
    // independent
    await t.call('POST', `/api/databases/${dup.body.id}/rows`, { cookie: ed, body: { cells: { [col]: 'solo copia' } } });
    assert.equal((await t.call('GET', `/api/databases/${d.id}`, { cookie: ed })).body.rows.length, 2);
    // the copy is searchable like any row
    assert.ok((await t.call('GET', '/api/search?q=uno', { cookie: ed })).body.some((h: any) => h.id === dst.id));

    assert.equal((await t.call('POST', `/api/databases/${d.id}/duplicate`, { cookie: viewer, body: { pageId: dst.id } })).status, 403);
    assert.equal((await t.call('POST', `/api/databases/${d.id}/duplicate`, { cookie: ed, body: { pageId: 'nope' } })).status, 404);
    assert.equal((await t.call('POST', `/api/databases/nope/duplicate`, { cookie: ed, body: { pageId: dst.id } })).status, 404);
    // 🔒 source or target hidden from the editor → 404 and nothing is created
    const admin = await t.login('admin@example.com');
    const secret = await mk('Secreta dup');
    const sd = (await t.call('POST', '/api/databases', { cookie: ed, body: { pageId: secret.id } })).body;
    await t.call('PUT', `/api/pages/${secret.id}/access`, { cookie: admin, body: { access: { everyone: 'none', grants: [] } } });
    assert.equal((await t.call('POST', `/api/databases/${sd.id}/duplicate`, { cookie: ed, body: { pageId: dst.id } })).status, 404);
    assert.equal((await t.call('POST', `/api/databases/${d.id}/duplicate`, { cookie: ed, body: { pageId: secret.id } })).status, 404);
  });
});

describe('files', () => {
  test('upload and get; any type, non-images only as a named download; size cap', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const fp = (await t.call('POST', '/api/pages', { cookie: ed, body: { parentId: null, title: 'Con archivos' } })).body.id;
    const up = await t.call('POST', `/api/files?pageId=${fp}`, { cookie: ed, raw: png, type: 'image/png' });
    assert.equal(up.status, 200);
    assert.match(up.body.url, /^file:[0-9a-f-]{36}$/);
    const got = await t.call('GET', `/api/files/${up.body.url.slice(5)}`, { cookie: viewer });
    assert.equal(got.status, 200);
    assert.deepEqual(got.bytes, png);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.equal(got.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal((await t.call('GET', `/api/files/${up.body.url.slice(5)}`)).status, 401);
    for (const [raw, type] of [['<svg onload=alert(1)/>', 'image/svg+xml'], ['<script>alert(1)</script>', 'text/html']]) {
      const u = await t.call('POST', `/api/files?pageId=${fp}&name=`  + encodeURIComponent('reporte año.html'), { cookie: ed, raw: Buffer.from(raw), type });
      assert.equal(u.status, 200);
      const g = await t.call('GET', `/api/files/${u.body.url.slice(5)}`, { cookie: viewer });
      assert.equal(g.headers.get('content-type'), 'application/octet-stream'); // never rendered
      assert.equal(g.headers.get('content-disposition'), "attachment; filename*=UTF-8''reporte%20a%C3%B1o.html");
      assert.match(g.headers.get('content-security-policy') ?? '', /sandbox/);
    }
    assert.equal((await t.call('POST', '/api/files', { cookie: ed, raw: Buffer.alloc(25 * 1024 * 1024 + 1), type: 'image/png' })).status, 413);
    assert.equal((await t.call('GET', '/api/files/nope', { cookie: ed })).status, 404);
  });
  test('files imported from AFFiNE are served from our DB; ones without data are 404', async () => {
    await t.pool.query(`insert into files (id, source, page_id, content_type, data) values ('copied1', 'affine', 'p', 'image/png', 'LOCALPNG'), ('empty1', 'affine', 'p', null, null)`);
    const r = await t.call('GET', '/api/files/copied1', { cookie: viewer });
    assert.equal(r.status, 200);
    assert.equal(r.bytes.toString(), 'LOCALPNG');
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal((await t.call('GET', '/api/files/empty1', { cookie: viewer })).status, 404);
  });
});

describe('history and trash', () => {
  const para = (text: string) => [{ type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }];
  const patch = async (id: string, version: number, body: object) => t.call('PATCH', `/api/pages/${id}`, { cookie: ed, body: { version, ...body } });

  test('autosaves by the same person within the window make one snapshot; restore always snapshots', async () => {
    process.env.VERSION_SNAPSHOT_MS = '600000';
    try {
      const p = await mk('Grupo');
      for (let v = 1; v <= 4; v++) assert.equal((await patch(p.id, v, { content: para('v' + v) })).status, 200);
      const list = (await t.call('GET', `/api/pages/${p.id}/versions`, { cookie: ed })).body;
      assert.deepEqual(list.map((x: any) => x.n), [1]);
      const r = await t.call('POST', `/api/pages/${p.id}/restore-version`, { cookie: ed, body: { version: 5, n: 1 } });
      assert.equal(r.status, 200);
      const after = (await t.call('GET', `/api/pages/${p.id}/versions`, { cookie: ed })).body;
      assert.deepEqual(after.map((x: any) => x.n), [5, 1]);
    } finally { process.env.VERSION_SNAPSHOT_MS = '0'; }
  });

  test('versions list (newest first), detail, readers may read', async () => {
    const p = await mk('Hist');
    await patch(p.id, 1, { content: para('uno') });
    await patch(p.id, 2, { title: 'Hist 2', content: para('dos') });
    const list = (await t.call('GET', `/api/pages/${p.id}/versions`, { cookie: viewer })).body;
    assert.deepEqual(list.map((v: any) => v.n), [2, 1]);
    assert.equal(list[0].title, 'Hist');
    assert.ok(list[0].updatedAt && list[0].updatedBy);
    const v = (await t.call('GET', `/api/pages/${p.id}/versions/2`, { cookie: viewer })).body;
    assert.equal(v.content[0].content[0].text, 'uno');
    assert.equal((await t.call('GET', `/api/pages/${p.id}/versions/99`, { cookie: ed })).status, 404);
    assert.equal((await t.call('GET', `/api/pages/${p.id}/versions/x`, { cookie: ed })).status, 400);
    assert.equal((await t.call('GET', '/api/pages/nope/versions', { cookie: ed })).status, 404);
  });

  test('restore-version writes a new version and keeps history; stale version is 409; reader 403', async () => {
    const p = await mk('Rest');
    await patch(p.id, 1, { content: para('uno') });
    await patch(p.id, 2, { content: para('dos') });
    const stale = await t.call('POST', `/api/pages/${p.id}/restore-version`, { cookie: ed, body: { version: 2, n: 1 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.current.version, 3);
    assert.equal((await t.call('POST', `/api/pages/${p.id}/restore-version`, { cookie: viewer, body: { version: 3, n: 1 } })).status, 403);
    const ok = await t.call('POST', `/api/pages/${p.id}/restore-version`, { cookie: ed, body: { version: 3, n: 1 } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.version, 4);
    assert.equal(ok.body.title, 'Rest');
    assert.equal(ok.body.content.length, 0); // version 1 was the empty page
    const list = (await t.call('GET', `/api/pages/${p.id}/versions`, { cookie: ed })).body;
    assert.deepEqual(list.map((v: any) => v.n), [3, 2, 1]); // nothing deleted, the pre-restore state was added
    assert.equal((await t.call('POST', `/api/pages/${p.id}/restore-version`, { cookie: ed, body: { version: 4, n: 77 } })).status, 404);
  });

  test('restore-version refuses locked pages', async () => {
    const a = await mk('ArchivoH'), b = await mk('ViejoH', a.id);
    await patch(b.id, 1, { content: para('x') });
    await t.pool.query('update pages set locked = true where id = $1', [a.id]);
    assert.equal((await t.call('POST', `/api/pages/${b.id}/restore-version`, { cookie: ed, body: { version: 2, n: 1 } })).status, 403);
    assert.equal((await t.call('GET', `/api/pages/${b.id}/versions`, { cookie: ed })).status, 200);
  });

  test('trash lists only the deleted page (newest first); restore brings back the subtree', async () => {
    const a = await mk('TrashA'), b = await mk('TrashB', a.id), c = await mk('TrashC', b.id), other = await mk('TrashOther');
    await t.call('DELETE', `/api/pages/${other.id}`, { cookie: ed });
    await new Promise((r) => setTimeout(r, 5));
    await t.call('DELETE', `/api/pages/${a.id}`, { cookie: ed });
    const list = (await t.call('GET', '/api/trash', { cookie: viewer })).body;
    const mine = list.filter((x: any) => x.title.startsWith('Trash'));
    assert.deepEqual(mine.map((x: any) => x.title), ['TrashA', 'TrashOther']);
    assert.equal(mine[0].deletedBy, 'ed@example.com');
    assert.equal(mine[0].parentTitle, '');
    assert.equal((await t.call('POST', `/api/pages/${a.id}/restore`, { cookie: viewer })).status, 403);
    assert.equal((await t.call('POST', `/api/pages/${a.id}/restore`, { cookie: ed })).status, 200);
    const tree = JSON.stringify((await t.call('GET', '/api/tree', { cookie: ed })).body);
    assert.ok(tree.includes(a.id) && tree.includes(b.id) && tree.includes(c.id));
    assert.equal((await t.call('GET', `/api/pages/${c.id}`, { cookie: ed })).status, 200);
    assert.equal((await t.call('POST', `/api/pages/${a.id}/restore`, { cookie: ed })).status, 404); // not in trash any more
  });

  test('restore: old parent if live (shows parentTitle), else the root; separately deleted children stay deleted', async () => {
    const p = await mk('Padre'), k = await mk('Hijo', p.id), g = await mk('Nieto', k.id);
    await t.call('DELETE', `/api/pages/${g.id}`, { cookie: ed });
    await new Promise((r) => setTimeout(r, 5));
    await t.call('DELETE', `/api/pages/${k.id}`, { cookie: ed });
    const list = (await t.call('GET', '/api/trash', { cookie: ed })).body.filter((x: any) => ['Hijo', 'Nieto'].includes(x.title));
    assert.deepEqual(list.map((x: any) => x.title), ['Hijo', 'Nieto']); // both were deleted on their own
    assert.equal(list[0].parentTitle, 'Padre');
    await t.call('POST', `/api/pages/${k.id}/restore`, { cookie: ed });
    assert.equal((await t.call('GET', `/api/pages/${k.id}`, { cookie: ed })).body.parentId, p.id);
    assert.equal((await t.call('GET', `/api/pages/${g.id}`, { cookie: ed })).status, 404); // Nieto was deleted before: still in trash
    // parent in trash → restore at the root
    await t.call('DELETE', `/api/pages/${p.id}`, { cookie: ed });
    await t.call('POST', `/api/pages/${g.id}/restore`, { cookie: ed });
    const back = (await t.call('GET', `/api/pages/${g.id}`, { cookie: ed })).body;
    assert.equal(back.parentId, null);
  });

  test('restore under a locked parent is refused', async () => {
    const a = await mk('LockP'), b = await mk('LockKid', a.id);
    await t.call('DELETE', `/api/pages/${b.id}`, { cookie: ed });
    await t.pool.query('update pages set locked = true where id = $1', [a.id]);
    assert.equal((await t.call('POST', `/api/pages/${b.id}/restore`, { cookie: ed })).status, 403);
  });
});
