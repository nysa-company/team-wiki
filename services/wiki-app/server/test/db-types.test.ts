import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';

let t: Ctx;
let ed: string, admin: string, other: string;
before(async () => {
  t = await setup();
  ed = await t.login('ed@example.com'); admin = await t.login('admin@example.com'); other = await t.login('ed2@example.com');
  await t.call('PUT', '/api/members/ed2@example.com', { cookie: admin, body: { role: 'editor' } });
});
after(() => t.close());

const call = (m: string, p: string, cookie: string, body?: unknown) => t.call(m, p, { cookie, body });
async function mkDb(cookie: string, title: string, cols: object[] = []) {
  const p = (await call('POST', '/api/pages', cookie, { parentId: null, title })).body;
  let d = (await call('POST', '/api/databases', cookie, { pageId: p.id })).body;
  if (cols.length) d = (await call('PATCH', `/api/databases/${d.id}`, cookie, { version: d.version, columns: [...d.columns, ...cols] })).body;
  return { page: p, db: d, title: d.columns[0].id as string };
}
const addRow = async (cookie: string, dbId: string, cells: object) => (await call('POST', `/api/databases/${dbId}/rows`, cookie, { cells })).body;

describe('new column types', () => {
  test('views gallery and list are accepted; unknown view type is not', async () => {
    const { db } = await mkDb(ed, 'Vistas');
    const views = [...db.views, { id: 'g', name: 'Galería', type: 'gallery', hidden: ['x'] }, { id: 'l', name: 'Lista', type: 'list' }];
    const r = await call('PATCH', `/api/databases/${db.id}`, ed, { version: db.version, views });
    assert.deepEqual([r.status, r.body.views.map((v: any) => v.type)], [200, ['table', 'gallery', 'list']]);
    assert.equal((await call('PATCH', `/api/databases/${db.id}`, ed, { version: r.body.version, views: [{ id: 'z', name: 'z', type: 'kanban' }] })).status, 400);
  });

  test('email and phone: cleaned, invalid refused, empty is null', async () => {
    const { db, title } = await mkDb(ed, 'Contactos', [{ id: 'e', name: 'Correo', type: 'email' }, { id: 'p', name: 'Tel', type: 'phone' }]);
    const r = await addRow(ed, db.id, { [title]: 'Ana', e: '  ana@example.com ', p: '+52 (55) 1234-5678' });
    assert.deepEqual([r.cells.e, r.cells.p], ['ana@example.com', '+52 (55) 1234-5678']);
    for (const bad of [{ e: 'javascript:alert(1)' }, { e: 'a@b' }, { e: '<a@b.co>' }, { e: 5 }, { p: 'llámame' }, { p: '1'.repeat(40) }, { e: ['x'] }]) {
      assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: bad })).status, 400, JSON.stringify(bad));
    }
    const c = await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { e: '   ', p: null } });
    assert.deepEqual([c.status, c.body.cells.e, c.body.cells.p], [200, null, null]);
  });

  test('formula cells cannot be written; formula result is searchable; editing the formula reindexes', async () => {
    const { db, title } = await mkDb(ed, 'Fórmulas', [{ id: 'n', name: 'Monto', type: 'number' }, { id: 'f', name: 'Doble', type: 'formula', formula: 'concat("zzdoble", prop("Monto") * 2)' }]);
    const r = await addRow(ed, db.id, { [title]: 'Uno', n: 21 });
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { f: 'hack' } })).status, 400);
    const hit = async (q: string) => (await call('GET', `/api/search?q=${q}`, ed)).body.length;
    assert.equal(await hit('zzdoble42'), 1);
    const d = (await call('GET', `/api/databases/${db.id}`, ed)).body;
    const cols = d.columns.map((c: any) => (c.id === 'f' ? { ...c, formula: 'concat("qqtriple", prop("Monto") * 3)' } : c));
    assert.equal((await call('PATCH', `/api/databases/${db.id}`, ed, { version: d.version, columns: cols })).status, 200);
    assert.deepEqual([await hit('zzdoble42'), await hit('qqtriple63')], [0, 1]);
    // an invalid formula is stored (the UI shows "Error"), it must not break search or reads
    const d2 = (await call('GET', `/api/databases/${db.id}`, ed)).body;
    assert.equal((await call('PATCH', `/api/databases/${db.id}`, ed, { version: d2.version, columns: d2.columns.map((c: any) => (c.id === 'f' ? { ...c, formula: 'constructor.constructor("x")()' } : c)) })).status, 200);
    assert.equal((await call('GET', `/api/search?q=Uno`, ed)).status, 200);
  });

  test('files: only existing file ids, cell gets name/type meta in the database', async () => {
    const { page, db, title } = await mkDb(ed, 'Archivos', [{ id: 'f', name: 'Adjuntos', type: 'files' }]);
    const up = await t.call('POST', `/api/files?pageId=${page.id}&name=${encodeURIComponent('foto.png')}`, { cookie: ed, raw: Buffer.from([1, 2, 3]), type: 'image/png' });
    const fid = up.body.url.slice(5);
    const r = await addRow(ed, db.id, { [title]: 'x', f: [fid, fid] });
    assert.deepEqual(r.cells.f, [fid]); // deduped
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { f: ['nope'] } })).status, 400);
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { f: 'texto' } })).status, 400);
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { f: Array(21).fill('a') } })).status, 400);
    const g = (await call('GET', `/api/databases/${db.id}`, ed)).body;
    assert.deepEqual(g.files, { [fid]: { name: 'foto.png', type: 'image/png' } });
  });

  test('a file uploaded on a 🔒 page cannot be attached by someone who cannot see it', async () => {
    const sec = (await call('POST', '/api/pages', admin, { parentId: null, title: 'Secreto archivos' })).body;
    await call('PUT', `/api/pages/${sec.id}/access`, admin, { access: { everyone: 'none', grants: [] } });
    const up = await t.call('POST', `/api/files?pageId=${sec.id}&name=s.pdf`, { cookie: admin, raw: Buffer.from('x'), type: 'application/pdf' });
    const fid = up.body.url.slice(5);
    const { db, title } = await mkDb(ed, 'Pública archivos', [{ id: 'f', name: 'Adj', type: 'files' }]);
    const r = await addRow(ed, db.id, { [title]: 'x' });
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { f: [fid] } })).status, 400);
    const ok = await call('PATCH', `/api/rows/${r.id}`, admin, { version: r.version, cells: { f: [fid] } });
    assert.equal(ok.status, 200);
    assert.equal((await call('GET', `/api/databases/${db.id}`, ed)).body.files?.[fid], undefined); // meta not revealed either
    assert.equal((await call('GET', `/api/databases/${db.id}`, admin)).body.files[fid].name, 's.pdf');
  });

  test('relation: ids must exist in the target database; restricted rows do not leak', async () => {
    const people = await mkDb(ed, 'Personas', []);
    const ana = await addRow(ed, people.db.id, { [people.title]: 'Ana' });
    const luis = await addRow(ed, people.db.id, { [people.title]: 'Luis' });
    const tasks = await mkDb(ed, 'Tareas', [{ id: 'r', name: 'Responsable', type: 'relation', relationDb: people.db.id }]);
    const t1 = await addRow(ed, tasks.db.id, { [tasks.title]: 'T1', r: [ana.id] });
    assert.deepEqual(t1.cells.r, [ana.id]);
    for (const bad of [['nope'], [t1.id], 'x']) assert.equal((await call('PATCH', `/api/rows/${t1.id}`, ed, { version: t1.version, cells: { r: bad } })).status, 400);
    const two = await call('PATCH', `/api/rows/${t1.id}`, ed, { version: t1.version, cells: { r: [ana.id, luis.id] } });
    assert.deepEqual(two.body.cells.r, [ana.id, luis.id]);
    // deleted rows cannot be linked
    await call('DELETE', `/api/rows/${luis.id}`, ed);
    assert.equal((await call('PATCH', `/api/rows/${t1.id}`, ed, { version: two.body.version, cells: { r: [ana.id, luis.id] } })).status, 200); // already linked: kept
    const t2 = await addRow(ed, tasks.db.id, { [tasks.title]: 'T2' });
    assert.equal((await call('PATCH', `/api/rows/${t2.id}`, ed, { version: t2.version, cells: { r: [luis.id] } })).status, 400);

    // a restricted database: its rows can't be linked by people who can't see it, nor found through the relation
    const sec = await mkDb(admin, 'Clientes 🔒', []);
    await call('PUT', `/api/pages/${sec.page.id}/access`, admin, { access: { everyone: 'none', grants: [] } });
    const cli = await addRow(admin, sec.db.id, { [sec.title]: 'Cliente secretoxyz' });
    assert.equal((await call('GET', `/api/databases/${sec.db.id}`, ed)).status, 404);
    assert.equal((await call('GET', '/api/databases', ed)).body.some((d: any) => d.id === sec.db.id), false);
    assert.equal((await call('GET', '/api/databases', admin)).body.some((d: any) => d.id === sec.db.id), true);
    // editor cannot point a relation column at it, nor link its rows
    const d = (await call('GET', `/api/databases/${tasks.db.id}`, ed)).body;
    const cols = [...d.columns, { id: 'r2', name: 'Cliente', type: 'relation', relationDb: sec.db.id }];
    assert.equal((await call('PATCH', `/api/databases/${tasks.db.id}`, ed, { version: d.version, columns: cols })).status, 400);
    // admin can; an editor then can't add new links to it but their edit keeps the admin's link
    const ok = await call('PATCH', `/api/databases/${tasks.db.id}`, admin, { version: d.version, columns: cols });
    assert.equal(ok.status, 200);
    const linked = await call('PATCH', `/api/rows/${t2.id}`, admin, { version: t2.version, cells: { r2: [cli.id] } });
    assert.equal(linked.status, 200);
    const edLink = await call('PATCH', `/api/rows/${t2.id}`, ed, { version: linked.body.version, cells: { r2: [cli.id, 'otro'] } });
    assert.equal(edLink.status, 400);
    const keep = await call('PATCH', `/api/rows/${t2.id}`, ed, { version: linked.body.version, cells: { r2: [cli.id] } });
    assert.equal(keep.status, 200);
    // the restricted row's title is nowhere in search for the editor (relation titles are not indexed), formula over the relation is empty server-side
    assert.deepEqual((await call('GET', '/api/search?q=secretoxyz', ed)).body, []);
    assert.equal((await call('GET', '/api/search?q=secretoxyz', admin)).body.length, 1);
    // someone else's editor can't read the restricted database through the relation target either
    assert.equal((await call('GET', `/api/databases/${sec.db.id}`, other)).status, 404);
    // relation without a target refuses links
    const d3 = (await call('GET', `/api/databases/${tasks.db.id}`, ed)).body;
    const open = await call('PATCH', `/api/databases/${tasks.db.id}`, ed, { version: d3.version, columns: [...d3.columns, { id: 'r3', name: 'Sin destino', type: 'relation' }] });
    assert.equal(open.status, 200);
    assert.equal((await call('PATCH', `/api/rows/${t2.id}`, ed, { version: keep.body.version, cells: { r3: [ana.id] } })).status, 400);
  });

  test('display=1: formula results and titles of related rows, never the titles of a 🔒 database', async () => {
    const people = await mkDb(ed, 'Gente visible');
    const ana = await addRow(ed, people.db.id, { [people.title]: 'Ana' });
    const sec = await mkDb(admin, 'Ocultos 🔒');
    await call('PUT', `/api/pages/${sec.page.id}/access`, admin, { access: { everyone: 'none', grants: [] } });
    const hid = await addRow(admin, sec.db.id, { [sec.title]: 'Secreto' });
    const tasks = await mkDb(admin, 'Tareas display', [
      { id: 'rv', name: 'Quién', type: 'relation', relationDb: people.db.id },
      { id: 'rs', name: 'Oculto', type: 'relation', relationDb: sec.db.id },
      { id: 'n', name: 'N', type: 'number' },
      { id: 'f', name: 'Doble', type: 'formula', formula: 'prop("N") * 2' },
      { id: 'g', name: 'Con', type: 'formula', formula: 'concat(prop("Quién"), "|", prop("Oculto"))' },
      { id: 'e', name: 'Mal', type: 'formula', formula: 'prop("Nada")' },
    ]);
    const row = await addRow(admin, tasks.db.id, { [tasks.title]: 'T', rv: [ana.id], rs: [hid.id], n: 4 });
    const plain = (await call('GET', `/api/databases/${tasks.db.id}`, ed)).body;
    assert.equal(plain.display, undefined);
    const d = (await call('GET', `/api/databases/${tasks.db.id}?display=1`, ed)).body.display;
    assert.deepEqual(d.relTitles, { [ana.id]: 'Ana' });
    assert.deepEqual(d.formulas[row.id], { f: '8', g: 'Ana|', e: 'Error' });
    const a = (await call('GET', `/api/databases/${tasks.db.id}?display=1`, admin)).body.display;
    assert.equal(a.relTitles[hid.id], 'Secreto');
    assert.equal(a.formulas[row.id].g, 'Ana|Secreto');
  });

  test('old data keeps working: unknown column ids and old types pass', async () => {
    const { db, title } = await mkDb(ed, 'Viejo', [{ id: 'n', name: 'N', type: 'number' }, { id: 'd', name: 'D', type: 'date' }, { id: 'c', name: 'C', type: 'checkbox' }, { id: 'm', name: 'M', type: 'multiSelect', options: [] }]);
    const r = await addRow(ed, db.id, { [title]: 'x', n: 1, d: '2026-01-02', c: true, m: ['a'], ghost: 'borrada' });
    assert.deepEqual([r.cells.n, r.cells.d, r.cells.c, r.cells.m, r.cells.ghost], [1, '2026-01-02', true, ['a'], 'borrada']);
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { n: 'uno' } })).status, 400);
    assert.equal((await call('PATCH', `/api/rows/${r.id}`, ed, { version: r.version, cells: { d: '' } })).body.cells.d, null);
  });
});
