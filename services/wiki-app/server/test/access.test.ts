import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';

const TOKEN = 'svc-token-for-tests-0123456789';
let t: Ctx;
const c: Record<string, string> = {}; // cookies by name
const who = { admin: 'admin@example.com', env: 'ed@example.com', ed2: 'ed2@example.com', inEd: 'ined@example.com', inRd: 'inrd@example.com', rd: 'rd@example.com', adm2: 'adm2@example.com' };
const ids: Record<string, string> = {};
/** the old 🔒: nobody but admins and these people (view) */
const lock = (...emails: string[]) => ({ access: { everyone: 'none', grants: emails.map((id) => ({ type: 'user', id, level: 'view' })) } });

const j = (cookie: string, body?: unknown) => ({ cookie, body });
const mk = async (title: string, parentId: string | null = null) => (await t.call('POST', '/api/pages', j(c.admin, { parentId, title }))).body.id as string;
const flatIds = (tree: any[]): string[] => tree.flatMap((n) => [n.id, ...flatIds(n.children)]);
const bearer = (email: string | null, token: string | null = TOKEN) => ({
  call: async (method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (email) headers['x-acting-user'] = email;
    const res = await fetch(t.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  },
});

before(async () => {
  t = await setup({ mcpServiceToken: TOKEN });
  for (const [k, e] of Object.entries(who)) c[k] = await t.login(e);
  assert.equal((await t.call('PUT', `/api/members/${who.ed2}`, j(c.admin, { role: 'editor' }))).status, 200);
  assert.equal((await t.call('PUT', `/api/members/${who.inEd}`, j(c.admin, { role: 'editor' }))).status, 200);
  assert.equal((await t.call('PUT', `/api/members/${who.adm2}`, j(c.admin, { role: 'admin' }))).status, 200);
  ids.pub = await mk('Publica zafiro');
  ids.sec = await mk('Secreta zafiro');
  ids.child = await mk('Hija zafiro', ids.sec);
  ids.grand = await mk('Nieta zafiro', ids.child);
  ids.dbPage = await mk('Tabla zafiro', ids.sec);
  const put = await t.call('PUT', `/api/pages/${ids.sec}/access`, j(c.admin, { access: { everyone: 'none', grants: [{ type: 'user', id: who.inEd, level: 'edit' }, { type: 'user', id: who.inRd.toUpperCase(), level: 'view' }] } }));
  assert.equal(put.status, 200);
  ids.db = (await t.call('POST', '/api/databases', j(c.admin, { pageId: ids.dbPage }))).body.id;
  ids.row = (await t.call('POST', `/api/databases/${ids.db}/rows`, j(c.admin, {}))).body.id;
  await t.pool.query(`insert into files (id, source, content_type, data, page_id) values ('f-sec', 'upload', 'image/png', 'x', $1), ('f-pub', 'upload', 'image/png', 'x', $2), ('f-none', 'upload', 'image/png', 'x', null)`, [ids.grand, ids.pub]);
  // history + trash inside the restricted subtree
  await t.call('PATCH', `/api/pages/${ids.grand}`, j(c.admin, { version: 1, title: 'Nieta zafiro v2' }));
  ids.gone = await mk('Borrada zafiro', ids.sec);
  await t.call('DELETE', `/api/pages/${ids.gone}`, j(c.admin));
  ids.gonePub = await mk('Borrada publica');
  await t.call('DELETE', `/api/pages/${ids.gonePub}`, j(c.admin));
});
after(() => t.close());

describe('roles', () => {
  test('resolution: fixed admin > members > EDITOR_EMAILS > reader; /api/me shape', async () => {
    const me = async (k: string) => (await t.call('GET', '/api/me', { cookie: c[k] })).body;
    const shape = (m: any) => [m.role, m.canEdit, m.isAdmin];
    assert.deepEqual(shape(await me('admin')), ['admin', true, true]);
    assert.deepEqual(shape(await me('adm2')), ['admin', true, true]);
    assert.deepEqual(shape(await me('ed2')), ['editor', true, false]);
    assert.deepEqual(shape(await me('env')), ['editor', true, false]);
    assert.deepEqual(shape(await me('rd')), ['reader', false, false]);
    assert.equal((await me('rd')).email, who.rd);
    // a members row beats EDITOR_EMAILS, a fixed admin beats a members row
    await t.pool.query(`insert into members (email, role) values ('ed@example.com', 'admin') on conflict (email) do update set role = 'admin'`);
    assert.equal((await me('env')).role, 'admin');
    await t.pool.query(`delete from members where email = 'ed@example.com'`);
    await t.pool.query(`insert into members (email, role) values ('admin@example.com', 'editor')`);
    assert.equal((await me('admin')).role, 'admin');
    await t.pool.query(`delete from members where email = 'admin@example.com'`);
  });
  test('editors cannot use admin endpoints; readers cannot write', async () => {
    for (const k of ['ed2', 'rd']) {
      assert.equal((await t.call('GET', '/api/members', { cookie: c[k] })).status, 403);
      const a = (await t.call('GET', `/api/pages/${ids.pub}/access`, { cookie: c[k] })).body; // anyone who sees it may look
      assert.deepEqual([a.level, a.canShare, a.log], [k === 'rd' ? 'view' : 'edit', false, []]);
    }
    assert.equal((await t.call('PUT', `/api/members/x@example.com`, j(c.ed2, { role: 'admin' }))).status, 403);
    assert.equal((await t.call('PUT', `/api/pages/${ids.pub}/access`, j(c.ed2, lock()))).status, 403);
    assert.equal((await t.call('POST', '/api/pages', j(c.rd, { parentId: null }))).status, 403);
  });
});

describe('members', () => {
  test('CRUD, normalisation, fixed admins', async () => {
    const put = await t.call('PUT', '/api/members/New.Person@EXAMPLE.COM', j(c.admin, { role: 'editor' }));
    assert.equal(put.status, 200);
    assert.deepEqual([put.body.email, put.body.role, put.body.fixed, put.body.addedBy], ['new.person@example.com', 'editor', false, who.admin]);
    assert.equal((await t.call('PUT', '/api/members/new.person@example.com', j(c.admin, { role: 'admin' }))).body.role, 'admin'); // upsert
    const list = (await t.call('GET', '/api/members', { cookie: c.adm2 })).body;
    const byEmail = Object.fromEntries(list.map((m: any) => [m.email, m]));
    assert.deepEqual([byEmail['new.person@example.com'].role, byEmail[who.admin].fixed, byEmail[who.admin].addedAt, byEmail[who.ed2].fixed], ['admin', true, null, false]);
    assert.equal((await t.call('DELETE', '/api/members/new.person@example.com', j(c.admin))).status, 200);
    assert.equal((await t.call('GET', '/api/members', { cookie: c.admin })).body.some((m: any) => m.email === 'new.person@example.com'), false);
    for (const bad of ['x@gmail.com', 'x@example.com.evil.com', '@example.com', 'a%20b@example.com']) {
      const r = await t.call('PUT', `/api/members/${bad}`, j(c.admin, { role: 'editor' }));
      assert.equal(r.status, 400, bad);
      assert.match(r.body.message, /Correo/);
    }
    assert.equal((await t.call('PUT', `/api/members/ok@example.com`, j(c.admin, { role: 'reader' }))).status, 400);
    // fixed admins: cannot be demoted or removed
    for (const [m, body] of [['PUT', { role: 'editor' }], ['DELETE', undefined]] as const) {
      const r = await t.call(m, `/api/members/${who.admin}`, j(c.adm2, body));
      assert.equal(r.status, 409);
      assert.match(r.body.message, /administrador/);
    }
    assert.equal((await t.call('GET', '/api/me', { cookie: c.admin })).body.role, 'admin');
  });
  test('a removed member is a reader again (role is resolved per request)', async () => {
    await t.call('PUT', '/api/members/temp@example.com', j(c.admin, { role: 'editor' }));
    const k = await t.login('temp@example.com');
    assert.equal((await t.call('POST', '/api/pages', j(k, { parentId: null, title: 'T' }))).status, 200);
    await t.call('DELETE', '/api/members/temp@example.com', j(c.admin));
    assert.equal((await t.call('POST', '/api/pages', j(k, { parentId: null, title: 'T' }))).status, 403);
  });
});

describe('page access endpoints', () => {
  test('GET/PUT access, validation, inheritedFrom', async () => {
    const a = (await t.call('GET', `/api/pages/${ids.sec}/access`, { cookie: c.admin })).body;
    const own = { everyone: 'none', grants: [{ type: 'user', id: who.inEd, level: 'edit' }, { type: 'user', id: who.inRd, level: 'view' }] };
    assert.deepEqual([a.own, a.effective, a.inheritedFrom, a.level, a.canShare, a.log.length], [own, own, null, 'full', true, 1]);
    const inh = (await t.call('GET', `/api/pages/${ids.child}/access`, { cookie: c.admin })).body;
    assert.deepEqual([inh.own, inh.effective, inh.inheritedFrom], [null, own, { id: ids.sec, title: 'Secreta zafiro' }]);
    const def = (await t.call('GET', `/api/pages/${ids.pub}/access`, { cookie: c.admin })).body;
    assert.deepEqual([def.own, def.effective, def.inheritedFrom], [null, { everyone: 'view', grants: [{ type: 'group', id: 'editores', level: 'edit' }] }, null]);
    const bad = [
      { access: { everyone: 'none', grants: [{ type: 'user', id: 'x@gmail.com', level: 'view' }] } },
      { access: { everyone: 'none', grants: [{ type: 'group', id: 'nope', level: 'view' }] } },
      { access: { everyone: 'owner', grants: [] } }, { access: { everyone: 'view' } }, {},
    ];
    for (const b of bad) assert.equal((await t.call('PUT', `/api/pages/${ids.pub}/access`, j(c.admin, b))).status, 400, JSON.stringify(b));
    assert.equal((await t.call('GET', '/api/pages/nope/access', { cookie: c.admin })).status, 404);
    assert.equal((await t.call('GET', `/api/pages/${ids.pub}/access`, { cookie: c.admin })).body.own, null); // bad PUTs changed nothing
  });
});

describe('restricted visibility (404, never 403)', () => {
  const hiddenFor = ['ed2', 'env', 'rd'] as const;
  const seesFor = ['admin', 'adm2', 'inEd', 'inRd'] as const;

  test('tree, home, page GET, crumbs and children', async () => {
    for (const k of hiddenFor) {
      const tree = flatIds((await t.call('GET', '/api/tree', { cookie: c[k] })).body);
      assert.ok(tree.includes(ids.pub), k);
      for (const id of [ids.sec, ids.child, ids.grand, ids.dbPage]) assert.ok(!tree.includes(id), `${k} tree ${id}`);
      for (const id of [ids.sec, ids.child, ids.grand, ids.dbPage]) assert.equal((await t.call('GET', `/api/pages/${id}`, { cookie: c[k] })).status, 404, `${k} ${id}`);
      const home = (await t.call('GET', '/api/me', { cookie: c[k] })).body.homePageId;
      assert.notEqual(home, ids.sec);
    }
    for (const k of seesFor) {
      const tree = flatIds((await t.call('GET', '/api/tree', { cookie: c[k] })).body);
      for (const id of [ids.sec, ids.child, ids.grand]) assert.ok(tree.includes(id), `${k} tree ${id}`);
      const g = await t.call('GET', `/api/pages/${ids.grand}`, { cookie: c[k] });
      assert.equal(g.status, 200, k);
      assert.deepEqual(g.body.crumbs.map((x: any) => x.id), [ids.sec, ids.child]);
    }
    // children of an open page never list restricted ones; the lock flag is for admins only
    const root = await mk('Raiz abierta');
    const inner = await mk('Interna cerrada', root);
    await t.call('PUT', `/api/pages/${inner}/access`, j(c.admin, lock(who.inEd)));
    assert.deepEqual((await t.call('GET', `/api/pages/${root}`, { cookie: c.rd })).body.children, []);
    assert.deepEqual((await t.call('GET', `/api/pages/${root}`, { cookie: c.inEd })).body.children.map((x: any) => x.id), [inner]);
    assert.equal((await t.call('GET', `/api/pages/${inner}`, { cookie: c.admin })).body.restricted, true);
    assert.equal((await t.call('GET', `/api/pages/${inner}`, { cookie: c.inEd })).body.restricted, undefined);
    const tr = (await t.call('GET', '/api/tree', { cookie: c.admin })).body;
    assert.equal(tr.find((n: any) => n.id === ids.sec).restricted, true);
    assert.equal((await t.call('GET', '/api/tree', { cookie: c.inEd })).body.find((n: any) => n.id === ids.sec).restricted, undefined);
  });

  test('nearest restricted ancestor wins (nested restriction)', async () => {
    const outer = await mk('Externa'), inner = await mk('Interna', outer), leaf = await mk('Hoja', inner);
    await t.call('PUT', `/api/pages/${outer}/access`, j(c.admin, lock(who.inRd)));
    await t.call('PUT', `/api/pages/${inner}/access`, j(c.admin, lock(who.inEd)));
    assert.equal((await t.call('GET', `/api/pages/${leaf}`, { cookie: c.inEd })).status, 200);
    assert.equal((await t.call('GET', `/api/pages/${leaf}`, { cookie: c.inRd })).status, 404);
    assert.equal((await t.call('GET', `/api/pages/${outer}`, { cookie: c.inEd })).status, 404);
    // crumbs only list the ancestors the viewer can see
    assert.deepEqual((await t.call('GET', `/api/pages/${leaf}`, { cookie: c.inEd })).body.crumbs.map((x: any) => x.id), [inner]);
    // lifting the restriction restores visibility
    await t.call('PUT', `/api/pages/${outer}/access`, j(c.admin, { access: null }));
    assert.equal((await t.call('GET', `/api/pages/${outer}`, { cookie: c.rd })).status, 200);
    assert.equal((await t.call('GET', `/api/pages/${leaf}`, { cookie: c.rd })).status, 404);
  });

  test('search (hits, path), databases and rows, files', async () => {
    for (const k of hiddenFor) {
      const hits = (await t.call('GET', '/api/search?q=zafiro', { cookie: c[k] })).body.map((h: any) => h.id);
      assert.deepEqual(hits, [ids.pub], k);
      assert.equal((await t.call('GET', `/api/databases/${ids.db}`, { cookie: c[k] })).status, 404, k);
      assert.equal((await t.call('GET', '/api/files/f-sec', { cookie: c[k] })).status, 404, k);
      assert.equal((await t.call('GET', '/api/files/f-pub', { cookie: c[k] })).status, 200, k);
      assert.equal((await t.call('GET', '/api/files/f-none', { cookie: c[k] })).status, 200, k);
    }
    for (const k of seesFor) {
      assert.equal((await t.call('GET', '/api/search?q=zafiro', { cookie: c[k] })).body.length, 5, k);
      assert.equal((await t.call('GET', `/api/databases/${ids.db}`, { cookie: c[k] })).status, 200, k);
      assert.equal((await t.call('GET', '/api/files/f-sec', { cookie: c[k] })).status, 200, k);
    }
    // restricted pages cannot crowd out search results of the open ones
    assert.equal((await t.call('GET', '/api/search?q=publica', { cookie: c.rd })).body.length, 1);
    // row writes in a hidden database look like a missing row
    assert.equal((await t.call('PATCH', `/api/rows/${ids.row}`, j(c.ed2, { version: 1, cells: {} }))).status, 404);
    assert.equal((await t.call('DELETE', `/api/rows/${ids.row}`, j(c.ed2))).status, 404);
    assert.equal((await t.call('POST', `/api/databases/${ids.db}/rows`, j(c.ed2, {}))).status, 404);
    assert.equal((await t.call('PATCH', `/api/databases/${ids.db}`, j(c.ed2, { version: 1, title: 'x' }))).status, 404);
  });

  test('versions and trash', async () => {
    for (const k of hiddenFor) {
      assert.equal((await t.call('GET', `/api/pages/${ids.grand}/versions`, { cookie: c[k] })).status, 404, k);
      assert.equal((await t.call('GET', `/api/pages/${ids.grand}/versions/1`, { cookie: c[k] })).status, 404, k);
      const trash = (await t.call('GET', '/api/trash', { cookie: c[k] })).body.map((x: any) => x.id);
      assert.deepEqual(trash, [ids.gonePub], k);
    }
    for (const k of seesFor) {
      assert.equal((await t.call('GET', `/api/pages/${ids.grand}/versions`, { cookie: c[k] })).body.length, 1, k);
      assert.equal((await t.call('GET', `/api/pages/${ids.grand}/versions/1`, { cookie: c[k] })).status, 200, k);
      assert.deepEqual((await t.call('GET', '/api/trash', { cookie: c[k] })).body.map((x: any) => x.id).sort(), [ids.gone, ids.gonePub].sort(), k);
    }
    assert.equal((await t.call('POST', `/api/pages/${ids.gone}/restore`, j(c.ed2))).status, 404);
    assert.equal((await t.call('POST', `/api/pages/${ids.grand}/restore-version`, j(c.ed2, { version: 2, n: 1 }))).status, 404);
  });
});

describe('restricted writes', () => {
  test('editor outside allowed gets 404 on every write path; admin and allowed editor write', async () => {
    const w = (k: string) => [
      ['PATCH', `/api/pages/${ids.child}`, { version: 1, title: 'hack' }],
      ['POST', '/api/pages', { parentId: ids.child, title: 'nueva' }],
      ['DELETE', `/api/pages/${ids.child}`, undefined],
      ['POST', `/api/pages/${ids.pub}/move`, { parentId: ids.child }], // into
      ['POST', `/api/pages/${ids.grand}/move`, { parentId: null }], // out of
      ['POST', '/api/databases', { pageId: ids.child }],
    ] as const;
    for (const k of ['ed2', 'env']) for (const [m, p, b] of w(k)) assert.equal((await t.call(m, p, j(c[k], b))).status, 404, `${k} ${m} ${p}`);
    assert.equal((await t.call('POST', '/api/files?pageId=' + ids.child, { cookie: c.ed2, raw: Buffer.from('x'), type: 'image/png' })).status, 404);
    assert.equal((await t.call('GET', `/api/pages/${ids.child}`, { cookie: c.admin })).body.title, 'Hija zafiro'); // nothing changed
    // allowed editor and admin can
    const mine = await t.call('POST', '/api/pages', j(c.inEd, { parentId: ids.child, title: 'del editor' }));
    assert.equal(mine.status, 200);
    assert.equal((await t.call('PATCH', `/api/pages/${mine.body.id}`, j(c.inEd, { version: 1, title: 'editada' }))).status, 200);
    assert.equal((await t.call('POST', '/api/pages', j(c.adm2, { parentId: ids.child, title: 'del admin' }))).status, 200);
    // a reader listed in allowed may read but not write
    assert.equal((await t.call('GET', `/api/pages/${ids.child}`, { cookie: c.inRd })).body.readOnly, true);
    assert.equal((await t.call('PATCH', `/api/pages/${ids.child}`, j(c.inRd, { version: 1, title: 'x' }))).status, 403);
    // restore / delete round trip inside the restricted subtree by the allowed editor
    assert.equal((await t.call('DELETE', `/api/pages/${mine.body.id}`, j(c.inEd))).status, 200);
    assert.equal((await t.call('POST', `/api/pages/${mine.body.id}/restore`, j(c.inEd))).status, 200);
  });
});

describe('bearer service auth', () => {
  test('good token acts as the user, with that user\'s role and visibility', async () => {
    assert.deepEqual((await bearer(who.ed2).call('GET', '/api/me')).body.role, 'editor');
    assert.equal((await bearer(who.adm2.toUpperCase()).call('GET', '/api/me')).body.email, who.adm2);
    assert.equal((await bearer(who.rd).call('GET', `/api/pages/${ids.grand}`)).status, 404);
    assert.equal((await bearer(who.inRd).call('GET', `/api/pages/${ids.grand}`)).status, 200);
    assert.equal((await bearer(who.rd).call('POST', '/api/pages', { parentId: null })).status, 403);
    // no Origin header on these requests (fetch from Node sends none): writes still work for bearer
    const made = await bearer(who.ed2).call('POST', '/api/pages', { parentId: null, title: 'Por servicio' });
    assert.equal(made.status, 200);
    assert.equal(made.body.updatedBy, who.ed2);
    const patched = await bearer(who.inEd).call('PATCH', `/api/pages/${made.body.id}`, { version: 1, title: 'Por servicio 2' });
    assert.equal(patched.body.updatedBy, who.inEd);
    const row = await bearer(who.inEd).call('PATCH', `/api/rows/${ids.row}`, { version: 1, cells: { a: 'x' } });
    assert.equal(row.body.updatedBy, who.inEd);
  });
  test('every service edit keeps a version (so wiki-mcp can revert each change); browser edits are batched', async () => {
    process.env.VERSION_SNAPSHOT_MS = '600000'; // the real 10-min batching window
    try {
      const svc = bearer(who.ed2);
      const p = (await svc.call('POST', '/api/pages', { parentId: null, title: 'Versiones servicio' })).body;
      let v = p.version;
      for (const title of ['A', 'B', 'C']) v = (await svc.call('PATCH', `/api/pages/${p.id}`, { version: v, title })).body.version;
      const ns = ((await svc.call('GET', `/api/pages/${p.id}/versions`)).body as { n: number }[]).map((x) => x.n).sort();
      assert.deepEqual(ns, [1, 2, 3]);
      const restored = await svc.call('POST', `/api/pages/${p.id}/restore-version`, { version: v, n: 2 });
      assert.equal(restored.body.title, 'A');
    } finally { process.env.VERSION_SNAPSHOT_MS = '0'; }
  });
  test('refused: wrong token, no acting user, user outside the domain or denied, scheme other than Bearer', async () => {
    assert.equal((await bearer(who.admin, 'wrong-token-of-the-same-length-xx').call('GET', '/api/me')).status, 401);
    assert.equal((await bearer(who.admin, 'x').call('GET', '/api/me')).status, 401);
    assert.equal((await bearer(who.admin, '').call('GET', '/api/me')).status, 401);
    assert.equal((await bearer(null).call('GET', '/api/me')).status, 401);
    assert.equal((await bearer('someone@gmail.com').call('GET', '/api/me')).status, 403);
    assert.equal((await bearer('bad@example.com').call('GET', '/api/me')).status, 403); // DENY_EMAILS
    const basic = await fetch(t.base + '/api/me', { headers: { authorization: `Basic ${TOKEN}`, 'x-acting-user': who.admin } });
    assert.equal(basic.status, 401);
    // a good cookie does not rescue a bad bearer
    const mixed = await fetch(t.base + '/api/me', { headers: { cookie: c.admin, authorization: 'Bearer nope', 'x-acting-user': who.admin } });
    assert.equal(mixed.status, 401);
  });
  test('no token configured: bearer is always refused; cookies still work and still need Origin', async () => {
    const off = await setup();
    try {
      const k = await off.login('admin@example.com');
      for (const tok of [TOKEN, '', 'undefined', 'null']) {
        const r = await fetch(off.base + '/api/me', { headers: { authorization: `Bearer ${tok}`, 'x-acting-user': 'admin@example.com' } });
        assert.equal(r.status, 401, tok);
      }
      assert.equal((await off.call('GET', '/api/me', { cookie: k })).status, 200);
      assert.equal((await off.call('POST', '/api/pages', { cookie: k, body: { parentId: null }, origin: null })).status, 403);
    } finally { await off.close(); }
  });
  test('cookie writes still need the Origin check', async () => {
    assert.equal((await t.call('POST', '/api/pages', { cookie: c.ed2, body: { parentId: null }, origin: 'http://evil.test' })).status, 403);
  });
});
