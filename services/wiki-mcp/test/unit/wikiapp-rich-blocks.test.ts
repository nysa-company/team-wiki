import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';
import { blocksToMarkdown, parseAppend, parseBlocks, planReplace, type Block } from '../../src/wikiapp/markdown.ts';
import { viewBase, type Db } from '../../src/wikiapp/db-render.ts';

const actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const t = (text: string) => [{ type: 'text', text, styles: {} }];
const para = (text: string, id?: string): Block => ({ id, type: 'paragraph', props: {}, content: t(text), children: [] });
const FILES = 'http://localhost:3100/api/files';

const db = (rows = 3): Db => ({
  id: 'db1', title: 'Tareas', columns: [
    { id: 'c1', name: 'Nombre', type: 'title' },
    { id: 'c2', name: 'Estado', type: 'select', options: [{ id: 'o1', value: 'Listo' }, { id: 'o2', value: 'Pendiente' }] },
    { id: 'c3', name: 'Etiquetas', type: 'multiSelect', options: [{ id: 'o1', value: 'A' }, { id: 'o2', value: 'B' }] },
    { id: 'c4', name: 'Hecho', type: 'checkbox' }, { id: 'c5', name: 'Monto', type: 'number' },
  ],
  rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, cells: { c1: `Fila ${i}`, c2: i % 2 ? 'o2' : 'o1', c3: ['o1', 'o2'], c4: i % 2 === 0, c5: i } })),
});
const dbBlock: Block = { id: 'b-db', type: 'database', props: { databaseId: 'db1' }, children: [] };
const ctx = (d: Db | null = db()) => ({ dbs: new Map([['db1', d]]) });

test('media, toggles and columns round-trip through markdown with the same blocks', () => {
  const md = [
    `![pie de foto](${FILES}/abc)`, `[📎 informe.pdf](${FILES}/def)`, `[🎬 demo.mp4](${FILES}/g)`, `[🔊 nota.mp3](https://example.com/x.mp3)`,
    '<details><summary>Detalle</summary>', 'texto **dentro**', '- item', '', '> 📌 aviso', '</details>',
    '<details><summary>Vacío</summary></details>',
    ':::columnas', ':::columna', 'izquierda', ':::', ':::columna 2', '# der', '<details><summary>anidado</summary>', 'x', '</details>', ':::', ':::',
  ].join('\n');
  const blocks = parseBlocks(md) as Block[];
  assert.deepEqual(blocks.map((b) => b.type), ['image', 'file', 'video', 'audio', 'toggleListItem', 'toggleListItem', 'columnList']);
  assert.equal(blocks[0].props!.url, 'file:abc');
  assert.equal(blocks[3].props!.url, 'https://example.com/x.mp3');
  assert.equal(blocks[4].children!.length, 3);
  assert.deepEqual(blocks[6].children!.map((c) => [c.type, c.props!.width, c.children!.length]), [['column', 1, 1], ['column', 2, 2]]);
  const back = blocksToMarkdown(blocks);
  assert.equal(back, md);
  assert.equal(planReplace(blocks, md).noop, true);
});

test('stored blocks with extra props show as markdown and keep their json when untouched', () => {
  const img: Block = { id: 'i1', type: 'image', props: { url: 'file:abc', caption: '', name: 'foto.png', previewWidth: 300 }, children: [] };
  const md = blocksToMarkdown([img, para('a', 'p')]);
  assert.equal(md, `![foto.png](${FILES}/abc)\na`);
  const plan = planReplace([img, para('a', 'p')], md.replace('\na', '\nb'));
  assert.equal(plan.content[0], img);
  // the old /files/ form and the api form both mean the same file
  assert.equal((parseBlocks('![x](http://localhost:3100/files/abc)')[0] as Block).props!.url, 'file:abc');
});

test('external image: block keeps the external url (the import hook decides what to do)', () => {
  const [b] = parseAppend('![logo](https://example.com/a.png)');
  assert.deepEqual([b.type, b.props!.url, b.props!.caption], ['image', 'https://example.com/a.png', 'logo']);
});

test('columns or toggles with unrepresentable children fall back to a token', () => {
  const col: Block = { id: 'cl', type: 'columnList', props: {}, children: [{ type: 'column', props: { width: 1 }, children: [{ type: 'mystery', props: {}, children: [] }] }] };
  assert.equal(blocksToMarkdown([col]), '⟦bloque cl columnas⟧');
  assert.throws(() => parseAppend('<details><summary>x</summary>\n⟦bloque a imagen⟧\n</details>'), /marcadores/);
});

test('database renders as a section; the same text maps back to the block untouched', () => {
  const md = blocksToMarkdown([para('antes', 'p1'), dbBlock, para('después', 'p2')], undefined, ctx());
  assert.equal(md, [
    'antes', '', 'Base de datos «Tareas» (id db1, 3 filas)', '| Nombre | Estado | Etiquetas | Hecho | Monto |', '|---|---|---|---|---|',
    '| Fila 0 | Listo | A, B | ✓ | 0 |', '| Fila 1 | Pendiente | A, B | ✗ | 1 |', '| Fila 2 | Listo | A, B | ✓ | 2 |', '', 'después',
  ].join('\n'));
  const cur = [para('antes', 'p1'), dbBlock, para('después', 'p2')];
  const same = planReplace(cur, md, undefined, ctx());
  assert.equal(same.noop, true);
  assert.deepEqual(same.notes, []);
  // text edit elsewhere keeps the very same database block
  const edited = planReplace(cur, md.replace('antes', 'ANTES'), undefined, ctx());
  assert.equal(edited.content[1], dbBlock);
});

test('editing cells in the section is ignored with a note; deleting it deletes the block (guarded)', () => {
  const cur = [para('antes', 'p1'), dbBlock];
  const md = blocksToMarkdown(cur, undefined, ctx());
  const p = planReplace(cur, md.replace('Fila 1', 'Cambiada'), undefined, ctx());
  assert.equal(p.noop, true);
  assert.equal(p.content[1], dbBlock);
  assert.match(p.notes[0], /editar_base\/agregar_filas/);
  const gone = planReplace(cur, 'antes', undefined, ctx());
  assert.equal(gone.content.length, 1);
  assert.ok(gone.removedRatio > 0.4);
  assert.throws(() => planReplace(cur, 'x\nBase de datos «Z» (id otra, 1 fila)\n| A |\n|---|\n| 1 |', undefined, ctx()), /no está en esta página/);
  assert.throws(() => parseAppend('Base de datos «Z» (id db1, 1 fila)\n| A |'), /solo de lectura/);
});

test('long databases are truncated with a trailer that still maps back; no access keeps a token', () => {
  const cur = [dbBlock];
  const md = blocksToMarkdown(cur, undefined, ctx(db(53)));
  assert.match(md, /^… y 3 filas más \(usa leer_base\)$/m);
  assert.equal(md.split('\n').filter((l) => l.startsWith('| Fila')).length, 50);
  assert.equal(planReplace(cur, md, undefined, ctx(db(53))).noop, true);
  const none = blocksToMarkdown(cur, undefined, ctx(null));
  assert.equal(none, '⟦bloque b-db base de datos (sin acceso)⟧');
  assert.equal(planReplace(cur, none, undefined, ctx(null)).noop, true);
});

test('viewBase: cells by column name, filter, paging', () => {
  const d = db(5);
  d.columns.push({ id: 'c6', name: 'Nombre', type: 'text' });
  const v = viewBase(d, { limite: 2 });
  assert.deepEqual(v.columns.map((c) => c.nombre), ['Nombre', 'Estado', 'Etiquetas', 'Hecho', 'Monto', 'Nombre (2)']);
  assert.deepEqual(v.columns.map((c) => c.tipo), ['titulo', 'seleccion', 'multiseleccion', 'casilla', 'numero', 'texto']); // same names crear_base takes
  assert.equal(v.filas.length, 2);
  assert.equal(v.siguiente, 2);
  assert.deepEqual(v.filas[0].celdas.Etiquetas, ['A', 'B']);
  assert.equal(v.filas[1].celdas.Estado, 'Pendiente');
  const last = viewBase(d, { limite: 2, desde: 4 });
  assert.equal(last.filas.length, 1);
  assert.equal(last.siguiente, undefined);
  const f = viewBase(d, { filtro: 'PENDIENTE' });
  assert.deepEqual(f.filas.map((r) => r.id), ['r1', 'r3']);
  assert.equal(f.total, 2);
});

interface Call { method: string; path: string; body?: any }
function fake(h: (c: Call) => unknown) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c: Call = { method: init.method!, path: url.replace('http://app.test', ''), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const r = h(c);
    return r instanceof Response ? r : new Response(JSON.stringify(r));
  }) as unknown as typeof fetch;
  return { calls, backend: new WikiAppBackend({ url: 'http://app.test', token: 'tok', store: new Store(':memory:', Date.now), fetch: f }) };
}
const pageJson = (content: Block[]) => ({ id: 'p1', title: 'T', icon: '', props: {}, content, version: 3, readOnly: false, children: [], crumbs: [] });

test('backend: leer_pagina fetches the database as the acting user; 403 keeps a "sin acceso" token', async () => {
  const ok = fake((c) => (c.path.startsWith('/api/databases/') ? db() : pageJson([dbBlock])));
  assert.match((await ok.backend.readPage({ docId: 'p1', actor })).markdown, /^Base de datos «Tareas» \(id db1, 3 filas\)/);
  const no = fake((c) => (c.path.startsWith('/api/databases/') ? new Response('{}', { status: 403 }) : pageJson([dbBlock])));
  assert.equal((await no.backend.readPage({ docId: 'p1', actor })).markdown, '⟦bloque b-db base de datos (sin acceso)⟧');
});

test('backend: editing around the database section sends the original block; ignored edits are reported', async () => {
  const cur = [para('a', 'p1'), dbBlock];
  const md = blocksToMarkdown(cur, undefined, ctx()).replace('Fila 0', 'Otra');
  const { calls, backend } = fake((c) => (c.path.startsWith('/api/databases/') ? db() : c.method === 'GET' ? pageJson(cur) : pageJson(cur)));
  const r = await backend.editPage({ docId: 'p1', markdown: md.replace('a\n', 'b\n'), mode: 'replace', confirm: false, maxRemovalRatio: 0.4, actor });
  assert.equal(r.kind, 'done');
  assert.match((r as any).summary, /solo de lectura/);
  assert.deepEqual(calls.find((c) => c.method === 'PATCH')!.body.content[1], dbBlock);
});

test('backend: leer_base pages through rows; buscar names the base of a row hit', async () => {
  const { backend } = fake((c) => {
    if (c.path.startsWith('/api/databases/')) return db(5);
    if (c.path.startsWith('/api/search')) return [{ id: 'p1', rowId: 'r3', title: 'Fila 3', path: 'Raíz / Proyectos', icon: '', snippet: '' }, { id: 'p9', title: 'Otra', path: 'Raíz', icon: '', snippet: '' }];
    return pageJson([dbBlock]);
  });
  const v: any = await backend.readDatabase({ id: 'db1', limit: 2, from: 2, actor });
  assert.deepEqual(v.filas.map((r: any) => r.id), ['r2', 'r3']);
  assert.equal(v.siguiente, 4);
  const hits = await backend.search({ query: 'fila', limit: 10, actor });
  assert.deepEqual(hits[0].row, { rowId: 'r3', page: 'Proyectos', base: 'Tareas', baseId: 'db1' });
  assert.equal(hits[1].row, undefined);
});

test('line breaks inside a block render as <br> and round-trip (callout and paragraph), instead of a placeholder', async () => {
  const { blocksToMarkdown, parseBlocks } = await import('../../src/wikiapp/markdown.ts');
  const t = (text: string, styles = {}) => ({ type: 'text', text, styles });
  const blocks = [
    { id: 'c1', type: 'callout', props: { emoji: '📌', color: 'yellow' }, content: [t('Aviso\nsegunda línea')], children: [] },
    { id: 'p1', type: 'paragraph', props: {}, content: [t('uno\n'), t('dos', { bold: true })], children: [] },
  ] as never;
  const md = blocksToMarkdown(blocks);
  assert.match(md, /> 📌 Aviso<br>segunda línea/);
  assert.match(md, /uno<br>\*\*dos\*\*/);
  assert.doesNotMatch(md, /⟦bloque/);
  const back = parseBlocks(md) as { content: { text: string }[] }[];
  assert.equal(back[0].content[0].text, 'Aviso\nsegunda línea');
  assert.equal(back[1].content[0].text, 'uno\n');
});

test('callouts keep a colour that is not their emoji\'s usual one ({amarillo} tag) and still round-trip', async () => {
  const { blocksToMarkdown, parseBlocks } = await import('../../src/wikiapp/markdown.ts');
  const co = (id: string, emoji: string, color: string) => ({ id, type: 'callout', props: { emoji, color }, content: [{ type: 'text', text: 'Hola', styles: {} }], children: [] });
  const blocks = [co('a', '💡', 'yellow'), co('b', '📌', 'yellow'), co('c', '⚠️', 'default'), co('d', '💡', 'gray')] as never;
  const md = blocksToMarkdown(blocks);
  assert.match(md, /> 💡\{amarillo\} Hola/);
  assert.match(md, /> 📌 Hola/);
  assert.match(md, /> ⚠️\{normal\} Hola/);
  assert.match(md, /> 💡 Hola/);
  assert.doesNotMatch(md, /⟦bloque/);
  const back = parseBlocks(md) as unknown as { props: { color: string }; content: { text: string }[] }[];
  assert.deepEqual(back.map((b) => b.props.color), ['yellow', 'yellow', 'default', 'gray']);
  assert.equal(back[0].content[0].text, 'Hola');
});

test('database cells as people see them: related titles (hidden ones dropped), file names, formula results', async () => {
  const { withDisplay, renderDatabaseSection } = await import('../../src/wikiapp/db-render.ts');
  const d = withDisplay({
    id: 'd', title: 'T', files: { f1: { name: 'acta.pdf' } },
    columns: [{ id: 't', name: 'Nombre', type: 'title' }, { id: 'r', name: 'Quién', type: 'relation' }, { id: 'a', name: 'Docs', type: 'files' }, { id: 'x', name: 'Doble', type: 'formula' }, { id: 'm', name: 'Correo', type: 'email' }],
    rows: [{ id: 'r1', cells: { t: 'Uno', r: ['p1', 'oculto'], a: ['f1'], m: 'a@example.com' } }],
    display: { relTitles: { p1: 'Ana' }, formulas: { r1: { x: '8' } } },
  });
  const md = renderDatabaseSection(d);
  assert.match(md, /\| Uno \| Ana \| acta\.pdf \| 8 \| a@example\.com \|/);
  assert.doesNotMatch(md, /oculto|p1|f1/);
});
