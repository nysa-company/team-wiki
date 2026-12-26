import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';
import { editDistance, fold, stem } from '../src/text.ts';
import { reindexSearch } from '../src/db/migrate.ts';

let t: Ctx;
let adm: string, rd: string;
before(async () => { t = await setup(); adm = await t.login('admin@example.com'); rd = await t.login('reader@example.com'); });
after(() => t.close());

const mk = async (title: string, parentId: string | null = null) => (await t.call('POST', '/api/pages', { cookie: adm, body: { parentId, title } })).body;
const body = (text: string) => [{ type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }];
const setBody = async (p: any, text: string) => t.call('PATCH', `/api/pages/${p.id}`, { cookie: adm, body: { version: p.version, content: body(text) } });
const find = async (q: string, cookie = adm) => (await t.call('GET', '/api/search?q=' + encodeURIComponent(q), { cookie })).body as { id: string; rowId?: string; title: string; path: string; snippet: string }[];

describe('search quality', () => {
  test('helpers: plural stem and edit distance', () => {
    assert.deepEqual(['procesos', 'vacaciones', 'politica', 'mes', 'bases'].map(stem), ['proceso', 'vacacion', 'politica', 'mes', 'base']);
    assert.equal(editDistance('intreno', 'interno', 2), 1); // swap
    assert.ok(editDistance('casa', 'perro', 1) > 1);
  });

  test('exact title > starts with > body only; archived title match below live title matches; plural both ways', async () => {
    const arch = await mk('99. Archivo');
    await t.call('PUT', '/api/settings', { cookie: adm, body: { archivePageId: arch.id } });
    const live = await mk('Equipo');
    const a = await mk('Zeta proceso viejo', arch.id);
    const b = await mk('Notas', live.id); await setBody(b, 'aquí se explica cada proceso de compras');
    const c = await mk('Procesos de compra', live.id);
    const d = await mk('Procesos', live.id);
    assert.deepEqual((await find('proceso')).map((h) => h.id), [d.id, c.id, a.id, b.id]); // exact (plural title), prefix, archived title match, live body-only
    assert.deepEqual((await find('procesos')).map((h) => h.id), [d.id, c.id, a.id, b.id]);
  });

  test('stopwords are ignored and folders above count: "política de vacaciones" finds Vacaciones inside Políticas', async () => {
    const pol = await mk('Políticas y prestaciones');
    const vac = await mk('Vacaciones', pol.id); await setBody(vac, 'doce días al año');
    const other = await mk('Descanso', pol.id); await setBody(other, 'incluye vacaciones y feriados');
    const r = await find('politica de vacaciones');
    assert.equal(r[0].id, vac.id);
    assert.equal(r[0].path, 'Políticas y prestaciones');
  });

  test('typos in titles: transposition and one wrong letter', async () => {
    const p = await mk('Reglamento interno');
    assert.equal((await find('reglamento intreno'))[0]?.id, p.id);
    assert.equal((await find('reglamnto'))[0]?.id, p.id);
    assert.deepEqual(await find('zzqqxx'), []);
  });

  test('a long question with no page that has every word gives the closest pages', async () => {
    const near = await mk('Tarifas de desarrollo 2031'); await setBody(near, 'incremento anual por cliente');
    await mk('Tarifas viejas'); // one word only: never shown
    assert.deepEqual((await find('acme tarifas 2031 desarrollos incremento 4%')).map((h) => h.id), [near.id]);
    assert.deepEqual((await find('tarifas 2031 incremento')).map((h) => h.id), [near.id]);
    assert.deepEqual(await find('tarifas zzqqxx'), []); // with two words both are needed
  });

  test('snippet starts on a word, shows the match and has ellipses', async () => {
    const p = await mk('Largo'); await setBody(p, 'palabra '.repeat(40) + 'tesoreria al final ' + 'otra '.repeat(40));
    const [h] = await find('tesoreria');
    assert.equal(h.id, p.id);
    assert.ok(h.snippet.startsWith('…') && h.snippet.endsWith('…') && h.snippet.includes('tesoreria') && h.snippet.length <= 160);
  });
});

describe('search in database rows', () => {
  test('row cells (text and select option) are searchable, edits reindex, trash hides them', async () => {
    const page = await mk('Directorio');
    const db = (await t.call('POST', '/api/databases', { cookie: adm, body: { pageId: page.id } })).body;
    const title = db.columns[0].id;
    const cols = [...db.columns, { id: 'rol', name: 'Rol', type: 'select', options: [{ id: 'o1', value: 'Tesorera', color: 'blue' }] }, { id: 'nota', name: 'Nota', type: 'text' }];
    await t.call('PATCH', `/api/databases/${db.id}`, { cookie: adm, body: { version: 1, columns: cols } });
    const row = (await t.call('POST', `/api/databases/${db.id}/rows`, { cookie: adm, body: { cells: { [title]: 'Zoraida Quintanilla', rol: 'o1', nota: 'vive en Mérida' } } })).body;
    const hit = async (q: string, cookie = adm) => (await find(q, cookie)).find((h) => h.rowId === row.id);
    const h = await hit('quintanilla');
    assert.equal(h?.id, page.id); // navigates to the page that holds the database
    assert.equal(h?.title, 'Zoraida Quintanilla');
    assert.equal(h?.path, 'Directorio');
    assert.ok(await hit('tesorera'));
    assert.ok(await hit('merida'));
    await t.call('PATCH', `/api/rows/${row.id}`, { cookie: adm, body: { version: 1, cells: { nota: 'vive en Oaxaca' } } });
    assert.equal(await hit('merida'), undefined);
    assert.ok(await hit('oaxaca'));
    // restricted: invisible to a reader, visible to an admin
    await t.call('PUT', `/api/pages/${page.id}/access`, { cookie: adm, body: { access: { everyone: 'none', grants: [] } } });
    assert.equal(await hit('quintanilla', rd), undefined);
    assert.ok(await hit('quintanilla', adm));
    await t.call('PUT', `/api/pages/${page.id}/access`, { cookie: adm, body: { access: null } });
    assert.ok(await hit('quintanilla', rd));
    await t.call('DELETE', `/api/rows/${row.id}`, { cookie: adm });
    assert.equal(await hit('quintanilla'), undefined);
  });

  test('a big table does not flood the results', async () => {
    const page = await mk('Catálogo');
    const db = (await t.call('POST', '/api/databases', { cookie: adm, body: { pageId: page.id } })).body;
    for (let i = 0; i < 30; i++) await t.call('POST', `/api/databases/${db.id}/rows`, { cookie: adm, body: { cells: { [db.columns[0].id]: `Gadget ${i}` } } });
    const r = await find('gadget');
    assert.equal(r.length, 15);
    assert.ok(r.every((h) => h.rowId));
  });
});

describe('search hides what the viewer cannot see', () => {
  test('restricted page and its typo/ancestor matches never reach a reader', async () => {
    const sec = await mk('Secretísimo');
    const kid = await mk('Plan confidencial', sec.id);
    await t.call('PUT', `/api/pages/${sec.id}/access`, { cookie: adm, body: { access: { everyone: 'none', grants: [] } } });
    for (const q of ['secretisimo', 'plan confidencial', 'secretisimo plan', 'secrtisimo', 'confidencal']) assert.deepEqual(await find(q, rd), [], q);
    assert.equal((await find('plan confidencial', adm))[0].id, kid.id);
  });
});

describe('page properties in search', () => {
  test('property values are found, rank below a title match, and edits reindex', async () => {
    const byTitle = await mk('Quiroga lineamientos');
    const byProp = await mk('Otra hoja');
    const r = await t.call('PATCH', `/api/pages/${byProp.id}`, { cookie: adm, body: { version: byProp.version, props: { Dueño: 'Quiroga Salinas', Estado: 'Zafiro' } } });
    assert.equal(r.status, 200);
    assert.deepEqual((await find('quiroga')).map((h) => h.id), [byTitle.id, byProp.id]);
    assert.equal((await find('zafiro'))[0]?.id, byProp.id);
    await t.call('PATCH', `/api/pages/${byProp.id}`, { cookie: adm, body: { version: r.body.version, props: { Estado: 'Otro' } } });
    assert.deepEqual(await find('zafiro'), []);
  });
});

describe('ñ is not n', () => {
  test('fold keeps ñ, drops other accents', () => {
    assert.equal(fold('AÑO Acción Pingüino Ñandú'), 'añ' + 'o accion pinguino ñandu');
  });

  test('ñ ≠ n, plurals, and accents still fold', async () => {
    const withTilde = await mk('Registro del cuñado');
    const without = await mk('Registro del cunado');
    const acc = await mk('Acción correctiva');
    assert.deepEqual((await find('cuñado')).map((h) => h.id), [withTilde.id]);
    assert.deepEqual((await find('cunado')).map((h) => h.id), [without.id]);
    assert.deepEqual((await find('cuñados')).map((h) => h.id), [withTilde.id]);
    assert.deepEqual((await find('cunados')).map((h) => h.id), [without.id]);
    assert.equal((await find('accion'))[0]?.id, acc.id);
    assert.equal((await find('registro del cuña'))[0]?.id, withTilde.id);
  });

  test('boot backfill refills old search text once and is safe to re-run', async () => {
    const p = await mk('Diseño de producción');
    await setBody(p, 'cada niño');
    await t.pool.query("update pages set search_text = 'diseno de produccion cada nino' where id = $1", [p.id]); // as stored before the change
    assert.deepEqual(await find('niño'), []);
    await t.pool.query("delete from app_meta where key = 'search_version'");
    await reindexSearch(t.pool);
    assert.equal((await find('diseño'))[0]?.id, p.id);
    assert.equal((await find('niño'))[0]?.id, p.id);
    await t.pool.query("update pages set search_text = 'x' where id = $1", [p.id]);
    await reindexSearch(t.pool); // marker set: no second pass
    assert.equal((await t.pool.query('select search_text from pages where id = $1', [p.id])).rows[0].search_text, 'x');
  });
});
