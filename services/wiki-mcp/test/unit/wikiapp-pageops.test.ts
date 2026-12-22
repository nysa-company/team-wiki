import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { insertBlock, WikiAppBackend } from '../../src/wikiapp/backend.ts';
import type { Actor, WriteDone } from '../../src/server/tools.ts';

const actor: Actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const para = (id: string) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text: id, styles: {} }], children: [] });

/** Tiny stateful wiki-app: pages with parent/sort, trash, files; enough for the page operations. */
function wiki() {
  const pages = new Map<string, any>([
    ['root', { id: 'root', parent: null, title: 'Raíz', icon: '', props: {}, content: [], version: 1, deleted: false }],
    ['dest', { id: 'dest', parent: null, title: 'Destino', icon: '', props: {}, content: [], version: 1, deleted: false }],
    ['a', { id: 'a', parent: 'root', title: 'A', icon: '📄', props: { Estado: 'Borrador' }, content: [para('p1'), para('p2')], version: 1, deleted: false }],
    ['b', { id: 'b', parent: 'root', title: 'B', icon: '', props: {}, content: [], version: 1, deleted: false }],
    ['c', { id: 'c', parent: 'root', title: 'C', icon: '', props: {}, content: [], version: 1, deleted: false }],
  ]);
  const order = ['root', 'dest', 'a', 'b', 'c'];
  type Call = { method: string; path: string; body?: any; raw?: Buffer; type?: string; user: string };
  const calls: Call[] = [];
  const files: { type: string; bytes: Buffer; name: string | null; pageId: string | null }[] = [];
  const hooks = { patch409: 0, labels: undefined as Record<string, string> | undefined };
  const sibs = (parent: string | null) => order.filter((i) => pages.get(i).parent === parent && !pages.get(i).deleted);
  const dto = (p: any) => {
    const crumbs: any[] = []; for (let x = p.parent; x; x = pages.get(x).parent) crumbs.unshift({ id: x, title: pages.get(x).title });
    return { id: p.id, title: p.title, icon: p.icon, props: p.props, content: p.content, version: p.version, readOnly: false, crumbs, children: sibs(p.id).map((i) => ({ id: i, title: pages.get(i).title, icon: '' })) };
  };
  const tree = (parent: string | null): any[] => sibs(parent).map((i) => ({ id: i, title: pages.get(i).title, children: tree(i) }));
  const f = (async (url: string, init: any) => {
    const path = String(url).replace('http://app.test', '');
    const isRaw = path.startsWith('/api/files');
    const c: Call = { method: init.method, path, user: new Headers(init.headers).get('x-acting-user')!, ...(isRaw ? { raw: Buffer.from(init.body), type: new Headers(init.headers).get('content-type')! } : { body: init.body ? JSON.parse(init.body) : undefined }) };
    calls.push(c);
    const ok = (j: unknown) => new Response(JSON.stringify(j));
    const bad = (status: number, message = '') => new Response(JSON.stringify({ message }), { status });
    if (isRaw) { const u = new URL('http://x' + path); files.push({ type: c.type!, bytes: c.raw!, name: u.searchParams.get('name'), pageId: u.searchParams.get('pageId') }); return ok({ url: `file:f${files.length}` }); }
    if (path === '/api/tree') return ok(tree(null));
    if (path === '/api/me' && hooks.labels) return ok({ settings: { labels: hooks.labels } }); // without labels: 404, like an older wiki-app
    if (path === '/api/pages' && c.method === 'POST') { const id = `n${order.length}`; pages.set(id, { id, parent: c.body.parentId, title: c.body.title, icon: '', props: {}, content: [], version: 1, deleted: false }); order.push(id); return ok(dto(pages.get(id))); }
    const m = /^\/api\/pages\/([^/]+)(?:\/(move|restore))?$/.exec(path);
    if (!m) return bad(404);
    const p = pages.get(m[1]);
    if (!p) return bad(404);
    if (c.method === 'GET') return p.deleted ? bad(404) : ok(dto(p));
    if (m[2] === 'move') {
      p.parent = c.body.parentId; order.splice(order.indexOf(p.id), 1);
      const after = c.body.afterId === null ? -1 : c.body.afterId === undefined ? Infinity : order.indexOf(c.body.afterId);
      if (c.body.afterId && after < 0) return bad(400, 'afterId no es un hermano de destino');
      order.splice(after === Infinity ? order.length : after + 1, 0, p.id); return ok({ ok: true });
    }
    if (m[2] === 'restore') { p.deleted = false; return ok({ ok: true }); }
    if (c.method === 'DELETE') { p.deleted = true; return ok({ ok: true }); }
    if (c.method === 'PATCH') {
      if (hooks.patch409 > 0) { hooks.patch409--; p.version++; p.content = [...p.content, para('other')]; return bad(409); }
      if (c.body.version !== p.version) return bad(409);
      Object.assign(p, { ...(c.body.title !== undefined ? { title: c.body.title } : {}), ...(c.body.icon !== undefined ? { icon: c.body.icon } : {}), ...(c.body.props ? { props: c.body.props } : {}), ...(c.body.content ? { content: c.body.content } : {}) });
      p.version++; return ok(dto(p));
    }
    return bad(405);
  }) as unknown as typeof fetch;
  const store = new Store(':memory:', Date.now);
  return { pages, order, calls, files, hooks, store, sibs, backend: new WikiAppBackend({ url: 'http://app.test', token: 'tok', store, fetch: f }) };
}
/** What the tool layer does after a write: append the audit row; returns the change id. */
const audit = (w: ReturnType<typeof wiki>, tool: string, r: WriteDone) =>
  String(w.store.appendAudit({ email: actor.email, sub: actor.sub, clientId: actor.clientId, tool, docId: r.docId, title: r.title, summary: r.summary, beforeRef: r.beforeRef, afterRef: r.afterRef }).seq);

test('mover_pagina moves under the folder after a sibling; revert puts it back in place (parent + position)', async () => {
  const w = wiki();
  const r = await w.backend.movePage({ docId: 'b', folder: 'Destino', actor });
  assert.deepEqual(w.sibs('dest'), ['b']); assert.deepEqual(w.sibs('root'), ['a', 'c']);
  assert.match(r.beforeRef!, /^page:/);
  assert.deepEqual(JSON.parse(r.beforeRef!.slice(5)), { k: 'move', parentId: 'root', afterId: 'a' });
  const id = audit(w, 'mover_pagina', r);
  assert.equal(await w.backend.docOfChange(id), 'b');
  await w.backend.revert({ changeId: id, actor });
  assert.deepEqual(w.sibs('root'), ['a', 'b', 'c']); assert.equal(w.pages.get('b').parent, 'root');
  // first position and "after" a given page
  const r2 = await w.backend.movePage({ docId: 'a', folder: 'Destino', actor });
  assert.deepEqual(JSON.parse(r2.beforeRef!.slice(5)), { k: 'move', parentId: 'root', afterId: null });
  await w.backend.movePage({ docId: 'c', folder: 'Destino', afterId: 'a', actor });
  assert.deepEqual(w.sibs('dest'), ['a', 'c']);
  await assert.rejects(w.backend.movePage({ docId: 'b', folder: 'No existe', actor }), /No existe la carpeta/);
  assert.ok(w.calls.every((c) => c.user === actor.email));
});

test('editar_propiedades merges properties, sends the version, is a noop when nothing changes, and revert restores title/icon/props', async () => {
  const w = wiki();
  const r = await w.backend.editProperties({ docId: 'a', title: 'A2', icon: '✅', estado: 'Vigente', dueno: 'Ana', revisado: '2026-12-20', actor });
  assert.equal(r.kind, 'done'); assert.equal(r.noop, undefined);
  assert.deepEqual(w.pages.get('a').props, { Estado: 'Vigente', 'Dueño': 'Ana', Revisado: '2026-12-20' });
  assert.equal(w.pages.get('a').title, 'A2');
  const patch = w.calls.find((c) => c.method === 'PATCH')!;
  assert.equal(patch.body.version, 1); assert.equal(patch.body.content, undefined); // content is never touched
  const id = audit(w, 'editar_propiedades', r);
  // content edited by someone else after this change: revert must not wipe it
  w.pages.get('a').content = [para('new')]; w.pages.get('a').version++;
  await w.backend.revert({ changeId: id, actor });
  assert.deepEqual(w.pages.get('a').props, { Estado: 'Borrador' }); assert.equal(w.pages.get('a').title, 'A'); assert.equal(w.pages.get('a').icon, '📄');
  assert.equal(w.pages.get('a').content[0].id, 'new');
  const n = await w.backend.editProperties({ docId: 'a', estado: 'Borrador', actor });
  assert.equal(n.noop, true);
});

test('papelera and restaurar_pagina are reversible, and revert undoes each', async () => {
  const w = wiki();
  const t = await w.backend.trashPage({ docId: 'a', actor });
  assert.equal(w.pages.get('a').deleted, true); assert.equal(t.title, 'A');
  const tid = audit(w, 'papelera', t);
  await w.backend.revert({ changeId: tid, actor });
  assert.equal(w.pages.get('a').deleted, false);
  w.pages.get('b').deleted = true;
  const r = await w.backend.restorePage({ docId: 'b', actor });
  assert.equal(w.pages.get('b').deleted, false); assert.equal(r.title, 'B');
  const rid = audit(w, 'restaurar_pagina', r);
  const u = await w.backend.revert({ changeId: rid, actor });
  assert.equal(w.pages.get('b').deleted, true);
  assert.equal(u.beforeRef, 'page:{"k":"trash"}'); // the undo itself can be undone
  assert.ok(!w.calls.some((c) => c.method === 'DELETE' && c.path.includes('/files'))); // nothing is ever hard-deleted
});

test('subir_archivo (base64 png): stores bytes with the sniffed type, inserts an image block after the given block, revert via version', async () => {
  const w = wiki();
  const r = await w.backend.uploadFile({ docId: 'a', base64: PNG.toString('base64'), name: 'foto.png', afterBlockId: 'p1', caption: 'Pie', actor });
  assert.equal(w.files.length, 1);
  assert.equal(w.files[0].type, 'image/png'); assert.equal(w.files[0].name, 'foto.png'); assert.equal(w.files[0].pageId, 'a'); assert.deepEqual(w.files[0].bytes, PNG);
  const c = w.pages.get('a').content;
  assert.deepEqual(c.map((b: any) => b.type), ['paragraph', 'image', 'paragraph']);
  assert.deepEqual(c[1].props, { url: 'file:f1', caption: 'Pie', name: 'foto.png' });
  assert.match(r.summary, /file:f1/); assert.equal(r.beforeRef, 'app:1');
  // claims png in the name but is a pdf: type comes from the bytes, block is a file
  const r2 = await w.backend.uploadFile({ docId: 'a', base64: Buffer.from('%PDF-1.4 x').toString('base64'), name: 'x.png', actor });
  assert.equal(w.files[1].type, 'application/pdf');
  assert.equal(w.pages.get('a').content.at(-1)!.type, 'file');
  assert.match(r2.summary, /archivo/);
});

test('subir_archivo: exactly one source, bad base64, unknown block, size cap, 409 retried once', async () => {
  const w = wiki();
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x', actor }), /exactamente uno/);
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x', url: 'https://x.example/a', base64: 'AAAA', actor }), /exactamente uno/);
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x', base64: '***', actor }), /base64/);
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x', base64: 'A'.repeat(36_000_000), actor }), /25 MB/);
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x', base64: PNG.toString('base64'), afterBlockId: 'nope', actor }), /No encontré el bloque/);
  assert.deepEqual(w.pages.get('a').content.map((b: any) => b.id), ['p1', 'p2']);
  // one concurrent save: re-read and insert again, once
  w.hooks.patch409 = 1;
  await w.backend.uploadFile({ docId: 'a', name: 'f.png', base64: PNG.toString('base64'), afterBlockId: 'p2', actor });
  assert.deepEqual(w.pages.get('a').content.map((b: any) => b.type), ['paragraph', 'paragraph', 'image', 'paragraph']);
  w.hooks.patch409 = 2;
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'g.png', base64: PNG.toString('base64'), actor }), /al mismo tiempo/);
});

test('subir_archivo with a url goes through the SSRF-safe download (private target refused, nothing stored)', async () => {
  const w = wiki();
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x.png', url: 'https://169.254.169.254/x', actor }), /no permitida/);
  await assert.rejects(w.backend.uploadFile({ docId: 'a', name: 'x.png', url: 'http://example.com/x.png', actor }), /https/);
  assert.equal(w.files.length, 0);
});

test('import wiring: external image blocks are downloaded (SSRF-safe path) and stored through POST /api/files with the page id', async () => {
  const { importExternalFiles } = await import('../../src/wikiapp/files.ts');
  const w = wiki();
  const blocks: any[] = [{ type: 'image', props: { url: 'https://img.example/a.png', caption: '' }, children: [] }, { type: 'image', props: { url: 'https://img2.example/b.png', caption: '' }, children: [] }];
  const warns: string[] = [];
  const deps = (w.backend as any).importDeps(actor, 'a', warns);
  // the real download refuses this one (private IP) and the other one is served by the mocked sockets
  deps.download = async (u: string) => { if (u.includes('img2')) throw new Error('El dominio apunta a una dirección no permitida.'); return { bytes: PNG, type: 'image/png', url: u }; };
  await importExternalFiles(blocks, actor, deps);
  assert.equal(blocks[0].props.url, 'file:f1'); assert.equal(w.files[0].pageId, 'a'); assert.equal(w.files[0].type, 'image/png'); assert.equal(w.files[0].name, 'a.png');
  assert.equal(blocks[1].props.url, 'https://img2.example/b.png');
  assert.match(warns[0], /img2\.example.*no permitida/);
  // default download is the guarded one: a literal private IP never reaches the network
  const real = (w.backend as any).importDeps(actor, 'a', []);
  await assert.rejects(real.download('https://127.0.0.1/x.png'), /no permitida/);
});

test('insertBlock: nested id, "final", unknown id', () => {
  const nested: any[] = [{ id: 'x', type: 'paragraph', props: {}, content: [], children: [para('inner')] }];
  const blk = para('new') as any;
  assert.deepEqual(insertBlock(nested, blk, 'inner')![0].children!.map((b: any) => b.id), ['inner', 'new']);
  assert.deepEqual(insertBlock(nested, blk, 'final')!.map((b: any) => b.id), ['x', 'new']);
  assert.equal(insertBlock(nested, blk, 'zzz'), null);
  assert.equal(nested[0].children.length, 1); // input not mutated
});

test('own names: reads show them, writes take them or the built-in ones and always store the built-in one', async () => {
  const w = wiki();
  await assert.rejects(w.backend.editProperties({ docId: 'a', estado: 'Otro', actor }), /Estado desconocido: "Otro". Estados: Vigente, Borrador/);
  w.hooks.labels = { Vigente: 'Publicada', Estado: 'Fase' };
  await w.backend.editProperties({ docId: 'a', estado: 'publicada', actor });
  assert.equal(w.pages.get('a').props.Estado, 'Vigente');
  assert.equal((await w.backend.readPage({ docId: 'a', actor })).properties!.Fase, 'Publicada');
  await w.backend.editProperties({ docId: 'a', estado: 'Borrador', actor });
  assert.equal(w.pages.get('a').props.Estado, 'Borrador');
});

test('"/" creates and moves at the top level, revert undoes the move, and a blank folder is refused', async () => {
  const w = wiki();
  const n = await w.backend.createPage({ folder: '/', title: 'Nueva', markdown: 'hola', actor });
  assert.equal(w.pages.get(n.docId).parent, null); assert.match(n.summary, /creada en \/$/);
  const id = audit(w, 'mover_pagina', await w.backend.movePage({ docId: 'b', folder: '/', actor }));
  assert.deepEqual(w.sibs(null), ['root', 'dest', n.docId, 'b']);
  await w.backend.revert({ changeId: id, actor });
  assert.deepEqual(w.sibs('root'), ['a', 'b', 'c']);
  for (const folder of [' ', '//']) {
    await assert.rejects(w.backend.createPage({ folder, title: 'X', markdown: '', actor }), /Indica una carpeta/);
    await assert.rejects(w.backend.movePage({ docId: 'b', folder, actor }), /Indica una carpeta/);
  }
});
