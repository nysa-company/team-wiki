import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';
import { selectBackend } from '../../src/server/select-backend.ts';
import { loadConfig } from '../../src/server/config.ts';
import { redirectHandler, wikiAppTarget } from '../../src/wikiapp/redirect.ts';
import type { Block } from '../../src/wikiapp/markdown.ts';

const actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const para = (t: string): Block => ({ id: t, type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });
interface Call { method: string; path: string; headers: Headers; body?: any }

function fake(handler: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c: Call = { method: init.method!, path: url.replace('http://app.test', ''), headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const r = handler(c);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, backend: new WikiAppBackend({ url: 'http://app.test', token: 'tok', store: new Store(':memory:', Date.now), fetch: f }) };
}
const page = (o: Partial<any> = {}) => ({ id: 'p1', title: 'T', icon: '', props: { Estado: 'Vigente' }, content: [para('a'), para('b')], version: 3, readOnly: false, children: [], crumbs: [{ id: 'r', title: 'Raíz' }], ...o });

test('every request sends the token and the acting user; read output is markdown + properties', async () => {
  const { calls, backend } = fake(() => ({ json: page() }));
  const p = await backend.readPage({ docId: 'p1', actor });
  assert.equal(p.markdown, 'a\nb');
  assert.deepEqual(p.properties, { Estado: 'Vigente', Carpeta: 'Raíz' });
  assert.equal(calls[0].headers.get('authorization'), 'Bearer tok');
  assert.equal(calls[0].headers.get('x-acting-user'), 'ana@example.test');
  await assert.rejects(backend.readPage({ docId: 'p1' }), /No autenticado/);
});

test('errors: 404/403 on read look the same; 403 on write is a permission message', async () => {
  const f = fake((c) => ({ status: c.method === 'GET' ? 403 : 403, json: { message: 'Solo lectura' } }));
  await assert.rejects(f.backend.readPage({ docId: 'x', actor }), /No existe o no tengo acceso/);
  const g = fake((c) => (c.method === 'GET' ? { json: page() } : { status: 403, json: { message: 'Solo lectura' } }));
  await assert.rejects(g.backend.editPage({ docId: 'p1', markdown: 'a\nz', mode: 'replace', confirm: false, maxRemovalRatio: 0.9, actor }), /No tienes permiso de edición/);
});

test('edit sends the version and only changed blocks; token blocks are kept', async () => {
  const img: Block = { id: 'img', type: 'mystery', props: {}, children: [] };
  const { calls, backend } = fake((c) => (c.method === 'GET' ? { json: page({ content: [para('a'), img] }) } : { json: page({ version: 4 }) }));
  const r = await backend.editPage({ docId: 'p1', markdown: 'A\n⟦bloque img bloque desconocido⟧', mode: 'replace', confirm: false, maxRemovalRatio: 0.9, actor });
  assert.equal(r.kind, 'done');
  const patch = calls.find((c) => c.method === 'PATCH')!;
  assert.equal(patch.body.version, 3);
  assert.equal(patch.body.content[1].id, 'img');
  assert.equal(patch.headers.get('x-acting-user'), actor.email);
  assert.equal((r as any).beforeRef, 'app:3');
});

test('409: re-reads and re-applies when it still applies; conflict message when it does not', async () => {
  let patches = 0;
  const mk = (theirs: Block[]) => fake((c) => {
    if (c.method === 'GET') return { json: patches ? page({ version: 4, content: theirs }) : page() };
    patches++;
    return patches === 1 ? { status: 409, json: { error: 'conflict', message: 'x' } } : { json: page({ version: 5 }) };
  });
  const ok = mk([para('a'), para('b'), para('c')]);
  const r = await ok.backend.editPage({ docId: 'p1', markdown: 'a\nB', mode: 'replace', confirm: false, maxRemovalRatio: 0.9, actor });
  assert.equal(r.kind, 'done');
  const last = ok.calls.filter((c) => c.method === 'PATCH').at(-1)!;
  assert.equal(last.body.version, 4);
  assert.deepEqual(last.body.content.map((b: Block) => b.content[0].text), ['a', 'B', 'c']);
  patches = 0;
  const bad = mk([para('a'), para('zzz')]);
  await assert.rejects(bad.backend.editPage({ docId: 'p1', markdown: 'a\nB', mode: 'replace', confirm: false, maxRemovalRatio: 0.9, actor }), /al mismo tiempo/);
});

test('removal guard and no-op', async () => {
  const { calls, backend } = fake(() => ({ json: page() }));
  assert.equal((await backend.editPage({ docId: 'p1', markdown: 'a\nb', mode: 'replace', confirm: false, maxRemovalRatio: 0.4, actor }) as any).noop, true);
  const r = await backend.editPage({ docId: 'p1', markdown: 'a', mode: 'replace', confirm: false, maxRemovalRatio: 0.4, actor });
  assert.equal(r.kind, 'needs_confirmation');
  assert.equal(calls.some((c) => c.method === 'PATCH'), false);
});

test('create: POST under the resolved folder, then PATCH content and properties', async () => {
  const tree = [{ id: 'f1', title: '01 Empresa', children: [{ id: 'f2', title: 'Personas', children: [] }] }];
  const { calls, backend } = fake((c) => (c.path === '/api/tree' ? { json: tree } : c.method === 'POST' ? { json: page({ id: 'n1', title: 'Nueva', version: 1 }) } : { json: page({ id: 'n1', title: 'Nueva', version: 2 }) }));
  const r = await backend.createPage({ folder: '01 Empresa/Personas', title: 'Nueva', markdown: '## 1. A\ntexto', estado: 'Borrador', actor });
  assert.equal(r.docId, 'n1');
  assert.equal(calls.find((c) => c.method === 'POST')!.body.parentId, 'f2');
  const p = calls.find((c) => c.method === 'PATCH')!;
  assert.deepEqual(p.body.props, { Estado: 'Borrador' });
  assert.equal(p.body.content[1].type, 'divider');
  await assert.rejects(backend.createPage({ folder: 'No existe', title: 'x', markdown: '', actor }), /No existe la carpeta/);
});

test('revert restores a saved app version; old AFFiNE rows are refused', async () => {
  const { calls, backend } = fake((c) => (c.method === 'GET' ? { json: page({ version: 7 }) } : { json: page({ version: 8 }) }));
  const r = await backend.revert({ changeId: 'version:p1:5', actor });
  assert.deepEqual(calls.find((c) => c.method === 'POST')!.body, { version: 7, n: 5 });
  assert.equal(r.summary, 'cambio version:p1:5 revertido');
  assert.equal(await backend.docOfChange('version:p1:5'), 'p1');
  const store = (backend as any).o.store as Store;
  const row = store.appendAudit({ email: actor.email, sub: 's', clientId: 'c', tool: 'editar_pagina', docId: 'p1', beforeRef: '12' });
  await assert.rejects(backend.revert({ changeId: String(row.seq), actor }), /AFFiNE/);
});

test('history merges the audit log with app versions', async () => {
  const { backend } = fake(() => ({ json: [{ n: 2, title: 'T', updatedAt: '2026-12-20T10:00:00Z', updatedBy: 'bea@example.test' }] }));
  const h = await backend.history({ docId: 'p1', limit: 10, actor });
  assert.equal(h[0].changeId, 'version:p1:2');
});

test('env selection', () => {
  const store = new Store(':memory:', Date.now);
  assert.equal(selectBackend({}, store).kind, 'stub');
  assert.equal(selectBackend({ WIKI_APP_URL: 'http://a', WIKI_APP_TOKEN: 't', WIKI_APP_PUBLIC_URL: 'https://w' }, store).kind, 'wikiapp');
  assert.throws(() => selectBackend({ WIKI_APP_URL: 'http://a' }, store), /together/);
  assert.throws(() => selectBackend({ WIKI_APP_URL: 'http://a', WIKI_APP_TOKEN: 't' }, store), /WIKI_APP_PUBLIC_URL/);
  const base = { ALLOWED_DOMAIN: 'example.com', BASE_URL: 'https://m.test', GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', DATA_DIR: '/d', VIEWER_HOSTS: 'wiki.test' };
  assert.throws(() => loadConfig({ ...base, ALLOWED_DOMAIN: undefined }), /ALLOWED_DOMAIN/);
  assert.deepEqual([loadConfig(base).wikiName, loadConfig({ ...base, ORG_NAME: 'Acme' }).wikiName], ['wiki', 'wiki de Acme']);
  assert.deepEqual([loadConfig(base).writesPerHour, loadConfig({ ...base, WRITES_PER_HOUR: '50' }).writesPerHour], [1000, 50]);
  for (const bad of ['1,000', '0', 'x']) assert.throws(() => loadConfig({ ...base, WRITES_PER_HOUR: bad }), /WRITES_PER_HOUR/);
  const cfg = loadConfig({ ...base, WIKI_APP_URL: 'http://a', WIKI_APP_TOKEN: 't', WIKI_APP_PUBLIC_URL: 'https://w/' }).wikiApp;
  assert.deepEqual(cfg?.redirectHosts, ['wiki.test']);
  assert.equal(cfg?.publicUrl, 'https://w');
});

test('viewer redirects', async () => {
  assert.equal(wikiAppTarget('/p/abc', '', 'https://w'), 'https://w/p/abc');
  assert.equal(wikiAppTarget('/f/abc', '', 'https://w'), 'https://w/p/abc');
  assert.equal(wikiAppTarget('/workspace/ws1/abc', '', 'https://w'), 'https://w/p/abc');
  assert.equal(wikiAppTarget('/workspace/ws1/all', '', 'https://w'), 'https://w/');
  assert.equal(wikiAppTarget('/', '', 'https://w'), 'https://w/');
  assert.equal(wikiAppTarget('/buscar', '?q=x', 'https://w'), 'https://w/buscar?q=x');
  const run = (hostname: string, hosts?: string[]) => {
    let out: any = 'next';
    redirectHandler('https://w', hosts)({ hostname, path: '/p/z', originalUrl: '/p/z' } as any, { redirect: (s: number, u: string) => (out = [s, u]) } as any, () => {});
    return out;
  };
  assert.deepEqual(run('wiki.test', ['wiki.test']), [301, 'https://w/p/z']);
  assert.equal(run('other.test', ['wiki.test']), 'next');
});
