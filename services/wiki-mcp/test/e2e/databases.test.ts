// Runs the database tools against a REAL local wiki-app. Skipped unless WIKI_APP_E2E_URL and WIKI_APP_E2E_TOKEN are set
// (local dev server with AUTH_DEV_LOGIN=true, MCP_SERVICE_TOKEN=<token>, ADMIN_EMAILS=dev@example.com). Creates its own page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';

const url = process.env.WIKI_APP_E2E_URL, token = process.env.WIKI_APP_E2E_TOKEN;
const actor = { email: process.env.WIKI_APP_E2E_EMAIL ?? 'dev@example.com', sub: 's', clientId: 'c' };

test('databases against a real wiki-app', { skip: !url || !token }, async () => {
  const store = new Store(':memory:', Date.now);
  const b = new WikiAppBackend({ url: url!, token: token!, store });
  const page = await (await fetch(url + '/api/pages', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-acting-user': actor.email, 'content-type': 'application/json' }, body: JSON.stringify({ parentId: null, title: 'e2e bases ' + Date.now() }) })).json() as { id: string };
  const created = await b.db.create({ docId: page.id, title: 'Tareas', columns: [{ nombre: 'Tarea', tipo: 'titulo' }, { nombre: 'Estado', tipo: 'seleccion', opciones: ['Abierta'] }, { nombre: 'Vence', tipo: 'fecha' }, { nombre: 'Horas', tipo: 'numero' }], rows: [{ Tarea: 'Uno', Horas: 1 }], actor });
  const read = async (p: string) => (await (await fetch(url + p, { headers: { authorization: `Bearer ${token}`, 'x-acting-user': actor.email } })).json()) as any;
  const pg = await read(`/api/pages/${page.id}`);
  const id = pg.content.find((x: any) => x.type === 'database').props.databaseId;
  assert.match(created.summary, /1 filas/);
  const add = await b.db.addRows({ id, rows: [{ Tarea: 'Dos', Estado: 'Nueva', Vence: '2026-03-01' }], createOptions: true, actor });
  let d = await read(`/api/databases/${id}`);
  assert.equal(d.rows.length, 2);
  const rid = d.rows[1].id;
  const ed = await b.db.editRows({ id, changes: [{ rowId: rid, cells: { Horas: 7 } }], createOptions: false, actor });
  const del = await b.db.deleteRows({ id, rowIds: [rid], actor });
  const eb = await b.db.edit({ id, changes: { titulo: 'Otro', quitarColumnas: ['Horas'], vista: { tipo: 'tablero', agruparPor: 'Estado' } }, actor });
  d = await read(`/api/databases/${id}`);
  assert.deepEqual([d.title, d.rows.length, d.columns.length, d.views[0].type], ['Otro', 1, 3, 'board']);
  const { decodeSnap } = await import('../../src/wikiapp/databases.ts');
  const rv = (w: { beforeRef?: string }) => b.db.revert({ snapshot: decodeSnap(w.beforeRef!), actor, changeId: 'x' });
  await rv(eb); await rv(del); await rv(ed); await rv(add);
  d = await read(`/api/databases/${id}`);
  assert.deepEqual([d.title, d.rows.length, d.columns.length, d.views[0].type], ['Tareas', 1, 4, 'table']);
  assert.equal(d.rows[0].cells[d.columns[3].id], 1);
  // readers cannot write
  await assert.rejects(b.db.addRows({ id, rows: [{ Tarea: 'x' }], createOptions: false, actor: { ...actor, email: 'reader@example.com' } }), /solo lectura|permiso/);
});
