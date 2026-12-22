import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';
import { DatabaseOps, type Db } from '../../src/wikiapp/databases.ts';
import { blocksToMarkdown, parseBlocks, planReplace, type Block } from '../../src/wikiapp/markdown.ts';
import { mcpCall, startHarness } from './server-harness.ts';

const actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const b = (id: string, type: string, props: object = {}): Block => ({ id, type, props, children: [] });
const para = (id: string, text: string): Block => ({ ...b(id, 'paragraph'), content: [{ type: 'text', text, styles: {} }] });
const page = [b('t', 'toc'), para('p', 'hola'), b('e', 'embed', { url: 'https://youtu.be/abc' }), b('s', 'synced', { syncId: 'sync-1' }), b('l', 'linkedDatabase', { databaseId: 'db-9', views: '[]' }), b('x', 'embed', { url: 'https://a.example/(x)' })];

test('contents and embeds are markdown; synced blocks and linked views are kept markers', () => {
  const md = blocksToMarkdown(page);
  assert.equal(md, '[TOC]\nhola\n[▶️ Insertar](https://youtu.be/abc)\n⟦bloque s bloque sincronizado⟧\n⟦bloque l vista de una base (id db-9: leer_base)⟧\n⟦bloque x contenido insertado⟧');
  assert.equal(planReplace(page, md).noop, true);
  const plan = planReplace(page, md.replace('hola', 'adiós'));
  assert.equal(plan.content.length, 6);
  for (const i of [0, 2, 3, 4, 5]) assert.equal(plan.content[i], page[i]); // the very same blocks, ids included
  assert.equal(parseBlocks('[▶️ Insertar](javascript:alert(1))').some((x) => 'type' in x && x.type === 'embed'), false);
});

test('leer_pagina gives synced content apart; one without access is left out', async () => {
  const f = (async (u: string) => {
    const path = new URL(u).pathname;
    const body: any = path === '/api/pages/p1' ? { id: 'p1', title: 'T', props: {}, content: [...page, b('s2', 'synced', { syncId: 'sync-2' })], children: [], crumbs: [] } : path === '/api/synced/sync-1' ? { content: [para('q', 'aviso común')] } : null;
    return new Response(JSON.stringify(body ?? { message: 'x' }), { status: body ? 200 : 404 });
  }) as typeof fetch;
  const r = await new WikiAppBackend({ url: 'http://w', token: 't', store: new Store(':memory:', Date.now), fetch: f }).readPage({ docId: 'p1', actor });
  assert.deepEqual(r.synced, [{ blockId: 's', markdown: 'aviso común' }]);
  assert.doesNotMatch(r.markdown, /aviso común/);
});

test('calendar view: picks the date column; removing it cleans the view and its totals', async () => {
  let db: Db = { id: 'd', pageId: 'p', title: 'B', version: 1, readOnly: false, rows: [], columns: [{ id: 'n', name: 'Nombre', type: 'title' }, { id: 'f', name: 'Vence', type: 'date' }], views: [{ id: 'v', name: 'Tabla', type: 'table', calc: { f: 'earliest', n: 'count' } }] };
  const ops = new DatabaseOps((async (_a: unknown, m: string, _p: string, body: any) => { if (m === 'PATCH') db = { ...db, ...body, version: db.version + 1 }; return db; }) as never);
  await assert.rejects(ops.edit({ id: 'd', changes: { vista: { tipo: 'calendario', fecha: 'Nombre' } }, actor }), /no lo es|isn’t one/);
  await ops.edit({ id: 'd', changes: { vista: { tipo: 'calendario' } }, actor });
  assert.deepEqual([db.views[0].type, db.views[0].dateBy], ['calendar', 'f']);
  assert.match(db.views[0].name, /Calendar/);
  await ops.edit({ id: 'd', changes: { quitarColumnas: ['Vence'] }, actor });
  assert.deepEqual([db.views[0].dateBy, db.views[0].calc], [undefined, { n: 'count' }]);
  await assert.rejects(ops.edit({ id: 'd', changes: { vista: { tipo: 'calendario' } }, actor }));
});

test('enviar_comentario reaches the wiki, without an audit row or a write slot', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    const res = await mcpCall(h, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'enviar_comentario', arguments: { texto: ' La página está vieja ', docId: 'doc-1' } } });
    const r = ((await res.json()) as any).result;
    assert.ok(!r.isError, JSON.stringify(r));
    assert.deepEqual(h.backend.calls, ['sendFeedback:doc-1:La página está vieja']);
    assert.equal(h.store.listAudit().length, 0);
  } finally { await h.close(); }
});
