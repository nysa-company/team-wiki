import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';
import { convertCells, mkColumn } from '../../src/wikiapp/databases.ts';
import { startHarness, callTool } from './server-harness.ts';

/** Tiny in-memory stand-in for wiki-app's page/database/row API (versions, soft delete, 409s). */
function fakeApp(opts: { readOnly?: boolean } = {}) {
  const page: any = { id: 'p1', title: 'Pagina', version: 1, readOnly: !!opts.readOnly, content: [{ id: 'b1', type: 'paragraph', props: {}, content: [], children: [] }, { id: 'b2', type: 'paragraph', props: {}, content: [], children: [] }] };
  const dbs = new Map<string, any>();
  const rows = new Map<string, any>();
  let n = 0;
  const view = (d: any) => ({ ...d, readOnly: !!opts.readOnly, rows: [...rows.values()].filter((r) => r.databaseId === d.id && !r.deleted).map(({ deleted, ...r }) => r) });
  const log: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace('http://app.test', ''), m = init.method!, body = init.body ? JSON.parse(String(init.body)) : {};
    log.push(`${m} ${path}`);
    const out = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    const forbid = () => (opts.readOnly && m !== 'GET' ? out({ message: 'Solo lectura' }, 403) : null);
    let x: RegExpExecArray | null;
    if (path === '/api/pages/p1') {
      if (m === 'GET') return out(page);
      const f = forbid(); if (f) return f;
      if (body.version !== page.version) return out({ error: 'conflict', message: 'x' }, 409);
      Object.assign(page, { content: body.content, version: page.version + 1 });
      return out(page);
    }
    if (path === '/api/pages/p1/restore-version') { page.content = page.content.filter((b: any) => b.type !== 'database'); page.version++; return out(page); }
    if (path === '/api/pages/p1/restore-version') { page.content = page.content.filter((b: any) => b.type !== 'database'); page.version++; return out(page); }
    if (path === '/api/databases' && m === 'POST') {
      const f = forbid(); if (f) return f;
      const d = { id: `d${++n}`, pageId: 'p1', title: '', columns: [{ id: 'c0', name: 'Nombre', type: 'title' }], views: [{ id: 'v0', name: 'Tabla', type: 'table' }], version: 1 };
      dbs.set(d.id, d); return out(view(d));
    }
    if ((x = /^\/api\/databases\/(\w+)$/.exec(path))) {
      const d = dbs.get(x[1]); if (!d) return out({ message: 'no' }, 404);
      if (m === 'GET') return out(view(d));
      const f = forbid(); if (f) return f;
      if (body.version !== d.version) return out({ error: 'conflict', message: 'x' }, 409);
      for (const k of ['title', 'columns', 'views']) if (body[k] !== undefined) d[k] = body[k];
      d.version++; return out(view(d));
    }
    if ((x = /^\/api\/databases\/(\w+)\/rows$/.exec(path))) {
      const f = forbid(); if (f) return f;
      const r = { id: `r${++n}`, databaseId: x[1], cells: body.cells ?? {}, version: 1, deleted: false };
      rows.set(r.id, r); return out(r);
    }
    if ((x = /^\/api\/rows\/(\w+)(\/restore)?$/.exec(path))) {
      const r = rows.get(x[1]); const f = forbid(); if (f) return f;
      if (!r) return out({ message: 'no' }, 404);
      if (x[2]) { r.deleted = false; return out({ ok: true }); }
      if (m === 'DELETE') { r.deleted = true; return out({ ok: true }); }
      if (body.version !== r.version) return out({ error: 'conflict', message: 'x' }, 409);
      r.cells = { ...r.cells, ...body.cells }; r.version++; return out(r);
    }
    return out({ message: 'unexpected ' + path }, 500);
  }) as unknown as typeof globalThis.fetch;
  return { page, dbs, rows, log, fetch };
}
const mkBackend = (app: ReturnType<typeof fakeApp>, store = new Store(':memory:', Date.now)) => new WikiAppBackend({ url: 'http://app.test', token: 't', store, fetch: app.fetch });
const actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const cols = [{ nombre: 'Tarea', tipo: 'titulo' as const }, { nombre: 'Estado', tipo: 'seleccion' as const, opciones: ['Abierta', 'Cerrada'] }, { nombre: 'Vence', tipo: 'fecha' as const }, { nombre: 'Horas', tipo: 'numero' as const }];

test('convertCells validates and converts per type', () => {
  const c = [
    { id: 't', name: 'Tarea', type: 'title' }, { id: 's', name: 'Estado', type: 'select', options: [{ id: 'o1', value: 'Abierta', color: 'red' }] },
    { id: 'm', name: 'Tags', type: 'multiSelect', options: [] }, { id: 'd', name: 'Vence', type: 'date' }, { id: 'n', name: 'Horas', type: 'number' },
    { id: 'k', name: 'Ok', type: 'checkbox' }, { id: 'e', name: 'Correo', type: 'email' }, { id: 'f', name: 'Calc', type: 'formula' }, { id: 'r', name: 'Rel', type: 'relation' },
  ];
  assert.deepEqual(convertCells(c, { tarea: 'x', ' estado ': 'abierta', Vence: '2026-02-28', Horas: '3.5', Ok: true, Correo: 'a@b.co', Rel: ['r1'] }, false),
    { t: 'x', s: 'o1', d: '2026-02-28', n: 3.5, k: true, e: 'a@b.co', r: ['r1'] });
  assert.throws(() => convertCells(c, { Estado: 'Nueva' }, false), /Opciones: "Abierta"/);
  const cc = structuredClone(c);
  const out = convertCells(cc, { Tags: ['a', 'b'], Estado: 'Nueva' }, true);
  assert.equal((out.t as any), undefined);
  assert.equal(cc[1].options!.length, 2);
  assert.equal(cc[2].options!.length, 2);
  for (const bad of [{ Vence: '2026-02-30' }, { Vence: '28/02/2026' }, { Horas: 'abc' }, { Ok: 'sí' }, { Correo: 'x' }, { Calc: 1 }, { Nope: 1 }, { Rel: [1] }])
    assert.throws(() => convertCells(structuredClone(c), bad as any, false), Error, JSON.stringify(bad));
});

test('crear_base: creates db, sets columns, rows and inserts the block at the position', async () => {
  const app = fakeApp(); const b = mkBackend(app);
  const r = await b.db.create({ docId: 'p1', title: 'Tareas', columns: cols, rows: [{ Tarea: 'Uno', Estado: 'Abierta', Horas: 2 }, { Tarea: 'Dos' }], after: 'b1', actor });
  assert.equal(r.kind, 'done');
  const d = [...app.dbs.values()][0];
  assert.deepEqual([d.title, d.columns.map((c: any) => c.type)], ['Tareas', ['title', 'select', 'date', 'number']]);
  assert.equal([...app.rows.values()].length, 2);
  assert.deepEqual(app.page.content.map((x: any) => x.id === 'b1' ? 'b1' : x.type), ['b1', 'database', 'paragraph']);
  assert.equal(app.page.content[1].props.databaseId, d.id);
  assert.equal(r.beforeRef, 'app:1');
  // title column given in the middle moves first; bad input writes nothing
  const app2 = fakeApp();
  await mkBackend(app2).db.create({ docId: 'p1', title: 'T', columns: [{ nombre: 'A', tipo: 'texto' }, { nombre: 'Nombre', tipo: 'titulo' }], actor });
  assert.deepEqual([...app2.dbs.values()][0].columns.map((c: any) => c.name), ['Nombre', 'A']);
  assert.equal(app2.page.content.at(-1).type, 'database');
  const app3 = fakeApp();
  await assert.rejects(mkBackend(app3).db.create({ docId: 'p1', title: 'T', columns: cols, rows: [{ Horas: 'x' }], actor }), /Horas/);
  await assert.rejects(mkBackend(app3).db.create({ docId: 'p1', title: 'T', columns: cols, after: 'nope', actor }), /bloque "nope"/);
  assert.equal(app3.dbs.size, 0);
  app3.page.content = []; // empty page, default position
  await mkBackend(app3).db.create({ docId: 'p1', title: 'T', columns: cols, actor });
  assert.deepEqual(app3.page.content.map((x: any) => x.type), ['database']);
});

test('crear_base retries once on a stale page version', async () => {
  const app = fakeApp(); const orig = app.fetch; let bumped = false;
  const f = (async (url: string, init: RequestInit) => {
    if (!bumped && init.method === 'PATCH' && url.endsWith('/api/pages/p1')) { bumped = true; app.page.version++; }
    return (orig as any)(url, init);
  }) as unknown as typeof fetch;
  const b = new WikiAppBackend({ url: 'http://app.test', token: 't', store: new Store(':memory:', Date.now), fetch: f });
  await b.db.create({ docId: 'p1', title: 'T', columns: cols, actor });
  assert.equal(app.page.content.filter((x: any) => x.type === 'database').length, 1);
});

test('editar_base, agregar/editar/borrar filas', async () => {
  const app = fakeApp(); const b = mkBackend(app);
  await b.db.create({ docId: 'p1', title: 'T', columns: cols, actor });
  const id = [...app.dbs.keys()][0];
  const add = await b.db.addRows({ id, rows: [{ Tarea: 'A', Estado: 'Abierta' }, { Tarea: 'B', Estado: 'Urgente' }], createOptions: true, actor });
  assert.match(add.summary, /2 filas agregadas/);
  assert.deepEqual(app.dbs.get(id).columns[1].options.map((o: any) => o.value), ['Abierta', 'Cerrada', 'Urgente']);
  await assert.rejects(b.db.addRows({ id, rows: [{ Tarea: 'C' }, { Estado: 'Otra' }], createOptions: false, actor }), /Fila 2.*Opciones/);
  assert.equal(app.rows.size, 2); // all-or-nothing validation
  const [r1, r2] = [...app.rows.values()];
  const ed = await b.db.editRows({ id, changes: [{ rowId: r1.id, cells: { Horas: 5, Vence: null } }], createOptions: false, actor });
  assert.equal(r1.cells[app.dbs.get(id).columns[3].id], 5);
  assert.match(ed.beforeRef!, /^db:/);
  await assert.rejects(b.db.editRows({ id, changes: [{ rowId: 'zz', cells: {} }], createOptions: false, actor }), /no existe la fila/);
  const del = await b.db.deleteRows({ id, rowIds: [r2.id], actor });
  assert.equal(r2.deleted, true);
  assert.match(del.summary, /papelera/);
  const e = await b.db.edit({ id, changes: { titulo: 'Nuevo', agregarColumnas: [{ nombre: 'Mail', tipo: 'correo' }], renombrarColumnas: [{ de: 'Horas', a: 'Hrs' }], opciones: [{ columna: 'Estado', renombrar: [{ de: 'Cerrada', a: 'Hecha' }] }], vista: { tipo: 'tablero', agruparPor: 'Estado' } }, actor });
  const d = app.dbs.get(id);
  assert.deepEqual([d.title, d.columns.map((c: any) => c.name), d.views[0].type, d.views[0].name, d.views[0].groupBy], ['Nuevo', ['Tarea', 'Estado', 'Vence', 'Hrs', 'Mail'], 'board', 'Tablero', d.columns[1].id]);
  assert.match(e.beforeRef!, /^db:/);
  await assert.rejects(b.db.edit({ id, changes: { quitarColumnas: ['Tarea'] }, actor }), /título/);
  await assert.rejects(b.db.edit({ id, changes: {}, actor }), /ningún cambio/);
});

test('partial failure is rolled back', async () => {
  const app = fakeApp(); const b = mkBackend(app);
  await b.db.create({ docId: 'p1', title: 'T', columns: cols, actor });
  const id = [...app.dbs.keys()][0]; const orig = app.fetch; let posts = 0;
  const f = (async (url: string, init: RequestInit) => (init.method === 'POST' && url.endsWith('/rows') && ++posts === 3 ? new Response('{}', { status: 500 }) : (orig as any)(url, init))) as unknown as typeof fetch;
  const b2 = new WikiAppBackend({ url: 'http://app.test', token: 't', store: new Store(':memory:', Date.now), fetch: f });
  await assert.rejects(b2.db.addRows({ id, rows: [{ Tarea: 'a' }, { Tarea: 'b' }, { Tarea: 'c' }], createOptions: false, actor }), /se deshicieron/);
  assert.equal([...app.rows.values()].filter((r) => !r.deleted).length, 0);
});

test('MCP: tools are gated, audited, and revertir undoes each kind of database change', async () => {
  const app = fakeApp();
  const h = await startHarness({}, (store) => mkBackend(app, store));
  try {
    const t = await h.login();
    const call = (name: string, args: object) => callTool(h, t.access_token, name, args);
    const c = await call('crear_base', { docId: 'p1', titulo: 'T', columnas: cols, filas: [{ Tarea: 'x' }] });
    assert.equal(c.isError, false, c.text);
    const id = [...app.dbs.keys()][0];
    const live = () => [...app.rows.values()].filter((r) => !r.deleted);
    const tcol = () => app.dbs.get(id).columns[0].id;

    const a = await call('agregar_filas', { id, filas: [{ Tarea: 'y' }, { Tarea: 'z' }] });
    assert.equal(a.isError, false, a.text);
    assert.equal(live().length, 3);
    const rid = live()[0].id;
    await call('editar_filas', { id, cambios: [{ filaId: rid, celdas: { Tarea: 'cambiada', Horas: 9 } }] });
    await call('borrar_filas', { id, filaIds: [rid] });
    await call('editar_base', { id, cambios: { titulo: 'Otro', quitarColumnas: ['Horas'] } });
    const audit = h.store.listAudit().reverse();
    assert.deepEqual(audit.map((r) => r.tool), ['crear_base', 'agregar_filas', 'editar_filas', 'borrar_filas', 'editar_base']);
    assert.ok(audit.every((r) => r.docId === 'p1'));
    assert.deepEqual(h.store.verifyAudit(), { ok: true });

    const rev = async (i: number) => { const r = await call('revertir', { changeId: String(audit[i].seq) }); assert.equal(r.isError, false, r.text); };
    await rev(4);
    assert.deepEqual([app.dbs.get(id).title, app.dbs.get(id).columns.length], ['T', 4]);
    await rev(3);
    assert.equal(live().length, 3);
    await rev(2);
    assert.deepEqual([app.rows.get(rid).cells[tcol()], app.rows.get(rid).cells[app.dbs.get(id).columns[3].id]], ['x', null]);
    await rev(1);
    assert.equal(live().length, 1);
    await rev(0); // page restored through the version path
    assert.ok(app.page.content.every((b: any) => b.type !== 'database'));
    // 5 writes + 5 reverts = 10 slots, one per call
  } finally { await h.close(); }
});

test('read-only person gets a clear permission error and nothing is audited', async () => {
  const app = fakeApp({ readOnly: true });
  app.dbs.set('d9', { id: 'd9', pageId: 'p1', title: '', columns: [{ id: 'c0', name: 'Nombre', type: 'title' }], views: [{ id: 'v', name: 'T', type: 'table' }], version: 1 });
  const h = await startHarness({}, (store) => mkBackend(app, store));
  try {
    const t = await h.login();
    const r = await callTool(h, t.access_token, 'agregar_filas', { id: 'd9', filas: [{ Nombre: 'x' }] });
    assert.ok(r.isError && /solo lectura/.test(r.text), r.text);
    assert.equal(h.store.listAudit().length, 0);
    const r2 = await callTool(h, t.access_token, 'crear_base', { docId: 'p1', titulo: 'T', columnas: cols });
    assert.ok(r2.isError && /solo lectura/.test(r2.text), r2.text);
  } finally { await h.close(); }
});

test('mkColumn: relation needs base, formula needs formula, and neither leaks to other types', () => {
  assert.equal(mkColumn({ nombre: 'Cliente', tipo: 'relacion', base: 'db1' }).relationDb, 'db1');
  assert.equal(mkColumn({ nombre: 'Doble', tipo: 'formula', formula: ' prop("N") * 2 ' }).formula, 'prop("N") * 2');
  assert.throws(() => mkColumn({ nombre: 'R', tipo: 'relacion' }), /necesita "base"/);
  assert.throws(() => mkColumn({ nombre: 'F', tipo: 'formula' }), /necesita "formula"/);
  assert.throws(() => mkColumn({ nombre: 'T', tipo: 'texto', base: 'db1' }), /solo las columnas de relación/);
  assert.throws(() => mkColumn({ nombre: 'T', tipo: 'texto', formula: '1' }), /solo las columnas de fórmula/);
});
