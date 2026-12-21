import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';
import { migrate } from '../src/db/migrate.ts';

// Notion-like sharing: levels per page, groups, who may share, and the ways a hidden page could leak.
let t: Ctx;
const c: Record<string, string> = {};
const who = { admin: 'admin@example.com', owner: 'owner@example.com', mate: 'mate@example.com', rd: 'rd@example.com', ed: 'ed@example.com' };
const call = (k: string, method: string, path: string, body?: unknown) => t.call(method, path, { cookie: c[k], body });
const mk = async (title: string, parentId: string | null = null, k = 'admin') => (await call(k, 'POST', '/api/pages', { parentId, title })).body.id as string;
const share = (k: string, id: string, access: unknown) => call(k, 'PUT', `/api/pages/${id}/access`, { access });
const user = (id: string, level: string) => ({ type: 'user', id, level });
const flat = (tree: any[]): any[] => tree.flatMap((n) => [n, ...flat(n.children)]);

before(async () => {
  t = await setup(); // ed@example.com is in EDITOR_EMAILS (fixed member of Editores)
  for (const [k, e] of Object.entries(who)) c[k] = await t.login(e);
});
after(() => t.close());

describe('levels per page', () => {
  test('a reader with Edit on one page writes there and only there; never creates root pages', async () => {
    const open = await mk('Abierta'), mine = await mk('Para rd');
    assert.equal((await share('admin', mine, { everyone: 'view', grants: [user(who.rd, 'edit')] })).status, 200);
    const p = (await call('rd', 'GET', `/api/pages/${mine}`)).body;
    assert.deepEqual([p.level, p.readOnly, p.canShare], ['edit', false, undefined]);
    assert.equal((await call('rd', 'PATCH', `/api/pages/${mine}`, { version: 1, title: 'Para rd 2' })).status, 200);
    assert.equal((await call('rd', 'POST', '/api/pages', { parentId: mine, title: 'Hija de rd' })).status, 200); // inherits Edit
    assert.equal((await call('rd', 'PATCH', `/api/pages/${open}`, { version: 1, title: 'x' })).status, 403);
    assert.equal((await call('rd', 'POST', '/api/pages', { parentId: null })).status, 403);
    assert.equal((await call('rd', 'GET', '/api/me')).body.canEdit, false);
    const tree = flat((await call('rd', 'GET', '/api/tree')).body);
    assert.equal(tree.find((n) => n.id === mine).editable, true);
    assert.equal(tree.find((n) => n.id === open).editable, undefined);
  });

  test('a child can open up below a closed parent: it shows at the top of the tree, the parent stays hidden', async () => {
    const closed = await mk('Cerrada'), kid = await mk('Abierta abajo', closed);
    await share('admin', closed, { everyone: 'none', grants: [] });
    await share('admin', kid, { everyone: 'view', grants: [] });
    const tree = (await call('rd', 'GET', '/api/tree')).body;
    assert.ok(tree.some((n: any) => n.id === kid), 'kid at the root');
    assert.ok(!flat(tree).some((n) => n.id === closed));
    const p = (await call('rd', 'GET', `/api/pages/${kid}`)).body;
    assert.deepEqual(p.crumbs, []);
    assert.equal((await call('rd', 'GET', `/api/pages/${closed}`)).status, 404);
    const a = (await call('rd', 'GET', `/api/pages/${kid}/access`)).body;
    assert.equal(a.inheritedFrom, null); // never names the hidden parent
  });
});

describe('who may share', () => {
  test('Full access shares, Edit does not; nobody locks themselves out; every change is logged', async () => {
    const p = await mk('Del equipo');
    await share('admin', p, { everyone: 'view', grants: [user(who.owner, 'full'), user(who.mate, 'edit')] });
    assert.equal((await share('mate', p, { everyone: 'edit', grants: [] })).status, 403);
    assert.equal((await share('owner', p, { everyone: 'view', grants: [user(who.mate, 'edit')] })).status, 400); // would drop owner's Full
    const ok = await share('owner', p, { everyone: 'none', grants: [user(who.owner, 'full'), user(who.mate, 'view')] });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.log.map((x: any) => x.by), [who.owner, who.admin]);
    assert.equal((await call('rd', 'GET', `/api/pages/${p}`)).status, 404);
    assert.equal((await call('mate', 'GET', `/api/pages/${p}`)).body.readOnly, true);
    // a subpage inherits Full: the owner may share it too, and set it back to inherit
    const sub = await mk('Sub', p, 'owner');
    assert.equal((await share('owner', sub, { everyone: 'view', grants: [user(who.owner, 'full')] })).status, 200);
    assert.equal((await call('rd', 'GET', `/api/pages/${sub}`)).status, 200);
    assert.equal((await share('owner', sub, null)).status, 200);
    assert.equal((await call('rd', 'GET', `/api/pages/${sub}`)).status, 404);
  });

  test('locked pages (99 Archivo): only admins change access', async () => {
    const p = await mk('Archivo');
    await share('admin', p, { everyone: 'view', grants: [user(who.owner, 'full')] });
    await t.pool.query('update pages set locked = true where id = $1', [p]);
    assert.equal((await call('owner', 'GET', `/api/pages/${p}`)).body.canShare, undefined);
    assert.equal(flat((await call('admin', 'GET', '/api/tree')).body).find((n) => n.id === p).editable, undefined); // no edit actions in the menu
    assert.equal((await share('owner', p, { everyone: 'none', grants: [user(who.owner, 'full')] })).status, 403);
    assert.equal((await share('admin', p, { everyone: 'none', grants: [] })).status, 200);
  });
});

describe('groups', () => {
  test('share with a group; membership changes apply on the next request; deleting a group removes its grants', async () => {
    const g = (await call('admin', 'POST', '/api/groups', { name: 'Producto' })).body;
    assert.equal((await call('admin', 'POST', '/api/groups', { name: 'Producto' })).status, 409);
    assert.equal((await call('rd', 'POST', '/api/groups', { name: 'Otro' })).status, 403);
    await call('admin', 'PATCH', `/api/groups/${g.id}`, { members: [who.rd.toUpperCase()] });
    const p = await mk('Roadmap');
    await share('admin', p, { everyone: 'none', grants: [{ type: 'group', id: g.id, level: 'edit' }] });
    assert.equal((await call('rd', 'GET', `/api/pages/${p}`)).body.level, 'edit');
    assert.equal((await call('mate', 'GET', `/api/pages/${p}`)).status, 404);
    const groups = (await call('rd', 'GET', '/api/groups')).body; // everyone may list groups to share
    assert.deepEqual(groups.find((x: any) => x.id === g.id).members, [who.rd]);
    assert.deepEqual(groups.find((x: any) => x.id === 'editores').fixed, [who.ed]);
    await call('admin', 'PATCH', `/api/groups/${g.id}`, { members: [] });
    assert.equal((await call('rd', 'GET', `/api/pages/${p}`)).status, 404);
    await call('admin', 'PATCH', `/api/groups/${g.id}`, { members: [who.rd] });
    assert.equal((await call('admin', 'DELETE', `/api/groups/${g.id}`)).status, 200);
    assert.deepEqual((await call('admin', 'GET', `/api/pages/${p}/access`)).body.own.grants, []);
    assert.equal((await call('admin', 'DELETE', '/api/groups/editores')).status, 409);
  });

  test('Editores: EDITOR_EMAILS and the members API (role editor) both edit by default; the default access is editable', async () => {
    const p = await mk('Normal');
    assert.equal((await call('ed', 'GET', `/api/pages/${p}`)).body.level, 'edit');
    assert.equal((await call('mate', 'GET', `/api/pages/${p}`)).body.level, 'view');
    await call('admin', 'PUT', `/api/members/${who.mate}`, { role: 'editor' });
    assert.equal((await call('mate', 'GET', `/api/pages/${p}`)).body.level, 'edit');
    assert.ok((await call('admin', 'GET', '/api/groups')).body.find((x: any) => x.id === 'editores').members.includes(who.mate));
    await call('admin', 'DELETE', `/api/members/${who.mate}`);
    assert.equal((await call('mate', 'GET', `/api/pages/${p}`)).body.level, 'view');
    assert.equal((await call('rd', 'PUT', '/api/access/default', { everyone: 'edit', grants: [] })).status, 403);
    assert.equal((await call('admin', 'PUT', '/api/access/default', { everyone: 'edit', grants: [] })).status, 200);
    assert.equal((await call('rd', 'GET', '/api/me')).body.canEdit, true);
    await call('admin', 'PUT', '/api/access/default', { everyone: 'view', grants: [{ type: 'group', id: 'editores', level: 'edit' }] });
    assert.equal((await call('rd', 'GET', '/api/me')).body.canEdit, false);
  });
});

describe('leaks through moves and the trash', () => {
  test('Edit inside a closed area cannot move an inheriting page out to an open place; Full can; same access is fine', async () => {
    const area = await mk('Area cerrada'), page = await mk('Secreto', area), area2 = await mk('Otra igual');
    const closed = { everyone: 'none', grants: [user(who.mate, 'edit')] };
    await share('admin', area, closed);
    await share('admin', area2, closed);
    const open = await mk('Abierta para mate');
    await share('admin', open, { everyone: 'view', grants: [user(who.mate, 'edit')] });
    assert.equal((await call('mate', 'POST', `/api/pages/${page}/move`, { parentId: open })).status, 403);
    assert.equal((await call('rd', 'GET', `/api/pages/${page}`)).status, 404);
    assert.equal((await call('mate', 'POST', `/api/pages/${page}/move`, { parentId: area2 })).status, 200); // same access
    await share('admin', area2, { everyone: 'none', grants: [user(who.mate, 'full')] });
    assert.equal((await call('mate', 'POST', `/api/pages/${page}/move`, { parentId: open })).status, 200); // Full may
  });

  test('restoring to the root (parent gone) a page that inherited closed access needs Full', async () => {
    const area = await mk('Cerrada 2'), page = await mk('Dentro', area);
    await share('admin', area, { everyone: 'none', grants: [user(who.mate, 'edit')] });
    assert.equal((await call('mate', 'DELETE', `/api/pages/${page}`)).status, 200);
    assert.equal((await call('admin', 'DELETE', `/api/pages/${area}`)).status, 200);
    assert.ok((await call('mate', 'GET', '/api/trash')).body.some((x: any) => x.id === page));
    assert.equal((await call('rd', 'GET', '/api/trash')).body.some((x: any) => x.id === page), false);
    assert.equal((await call('mate', 'POST', `/api/pages/${page}/restore`)).status, 403);
    assert.equal((await call('admin', 'POST', `/api/pages/${page}/restore`)).status, 200);
  });
});

describe('migration from 🔒', () => {
  test('once: editors join Editores, restricted pages become "everyone: none" + their emails; later changes stick', async () => {
    const p = await mk('Vieja cerrada');
    await t.pool.query(`insert into members (email, role) values ('old@example.com', 'editor')`);
    await t.pool.query(`update pages set restricted = true, allowed = '{old@example.com,rd@example.com}' where id = $1`, [p]);
    await t.pool.query(`delete from app_meta where key = 'access_v2'`);
    await migrate(t.pool);
    const own = (await call('admin', 'GET', `/api/pages/${p}/access`)).body.own;
    assert.deepEqual(own, { everyone: 'none', grants: [user('old@example.com', 'edit'), user(who.rd, 'view')] });
    assert.equal((await t.pool.query(`select count(*)::int n from members where role = 'editor'`)).rows[0].n, 0);
    await share('admin', p, null);
    await migrate(t.pool); // runs on every start: must not restrict it again
    assert.equal((await call('admin', 'GET', `/api/pages/${p}/access`)).body.own, null);
  });
});
