import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Column, Database, Row } from '../../shared/contract.ts';
import { embedOf, EMBED_HOSTS } from '../../shared/embed.ts';
import { csvText, decodeCsv, parseCsv, planImport, toCsv } from './csv.ts';
import { addMonths, applyView, calcText, emptyEnv, monthDays } from './dbutil.ts';

const cols: Column[] = [
  { id: 't', name: 'Nombre', type: 'title' }, { id: 'n', name: 'Monto', type: 'number' }, { id: 'd', name: 'Fecha', type: 'date' },
  { id: 's', name: 'Área', type: 'select', options: [{ id: 'o1', value: 'Ventas', color: 'blue' }] }, { id: 'c', name: 'Hecho', type: 'checkbox' },
  { id: 'f', name: 'Doble', type: 'formula', formula: 'prop("Monto") * 2' }, { id: 'p', name: 'Tel', type: 'phone' },
];
const row = (id: string, cells: Row['cells']): Row => ({ id, cells, icon: '', content: [], version: 1 } as unknown as Row);
const db = { id: 'x', pageId: 'p', title: '', columns: cols, views: [], rows: [row('1', { t: 'a', n: 1, d: '2026-12-01', s: 'o1' }), row('2', { t: 'b', n: 2, d: '2026-12-31', c: true }), row('3', { t: 'c', n: 6 }), row('4', {})], templates: [], defaultTemplate: null } as unknown as Database;
const col = (id: string) => cols.find((c) => c.id === id)!;
const calc = (k: Parameters<typeof calcText>[0], id: string) => calcText(k, col(id), db.rows, db, emptyEnv);

test('totals', () => {
  assert.deepEqual(['count', 'filled', 'empty', 'pctEmpty', 'sum', 'avg', 'median', 'min', 'max', 'range'].map((k) => calc(k as 'sum', 'n')), ['4', '3', '1', '25%', '9', '3', '2', '1', '6', '5']);
  assert.deepEqual([calc('sum', 'f'), calc('range', 'd'), calc('filled', 'c'), calc('unique', 's')], ['18', '30 días', '1', '1']);
  assert.equal(calcText('sum', col('n'), [], db, emptyEnv), '');
  assert.equal(calcText('latest', col('n'), db.rows, db, emptyEnv), '');
});

test('a filter on a deleted option does not hide every row', () => {
  const v = (value: string) => applyView(db, { id: 'v', name: '', type: 'table', filter: [{ columnId: 's', op: 'is', value }] }).length;
  assert.deepEqual([v('o1'), v('gone')], [1, 4]);
});

test('calendar months do not depend on the time zone', () => {
  const dec = monthDays('2026-12');
  assert.deepEqual([dec.length, dec[0], dec.includes('2026-12-31'), dec[dec.length - 1]], [35, '2026-11-29', true, '2027-01-02']);
  assert.equal(monthDays('2026-02').length, 28);
  assert.deepEqual([addMonths('2026-12', 1), addMonths('2026-01', -1)], ['2027-01', '2025-12']);
});

test('CSV: quotes, line breaks, separators and encodings', () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, ""y""","1\n2"\r\n\r\n'), [['a', 'b'], ['x, "y"', '1\n2']]);
  assert.deepEqual(parseCsv('a;b\n1,5;2'), [['a', 'b'], ['1,5', '2']]);
  assert.equal(decodeCsv(new Uint8Array([0xc1, 0x72, 0x65, 0x61]).buffer), 'Área');
  assert.equal(decodeCsv(new TextEncoder().encode('Área').buffer as ArrayBuffer), 'Área');
  const out = toCsv([['=1+1', '@x', '+52 55 1234', '-5', '-cmd', 'a;b']]);
  assert.equal(out, '\uFEFF\'=1+1,\'@x,+52 55 1234,-5,\'-cmd,"a;b"');
});

test('CSV import: matches by name, adds text properties, makes options, reports what it could not read', () => {
  let n = 0;
  const p = planImport(db, parseCsv('nombre,area,Fecha,Hecho,Monto,Nota,Doble\nUno,Ventas,31/12/2026,Sí,"1,200.50",hola,9\nDos,Legal,2026-02-30,no,abc,,'), () => `u${n++}`);
  assert.deepEqual([p.matched, p.added, p.skipped, p.lost], [['Nombre', 'Área', 'Fecha', 'Hecho', 'Monto'], ['Nota'], ['Doble'], 2]);
  const nota = p.columns.find((c) => c.name === 'Nota')!, legal = p.columns.find((c) => c.id === 's')!.options!.find((o) => o.value === 'Legal')!;
  assert.deepEqual(p.rows, [{ t: 'Uno', s: 'o1', d: '2026-12-31', c: true, n: 1200.5, [nota.id]: 'hola' }, { t: 'Dos', s: legal.id, c: false }]);
  assert.equal(col('s').options!.length, 1); // the plan does not touch the database
  // what we export comes back the same
  const out = toCsv([cols.map((c) => c.name), ...db.rows.slice(0, 3).map((r) => cols.map((c) => csvText(db, emptyEnv, r, c)))]);
  const back = planImport(db, parseCsv(out), () => 'z');
  assert.deepEqual([back.lost, back.rows[0]], [0, { t: 'a', n: 1, d: '2026-12-01', s: 'o1', c: false }]);
});

test('embeds: only known services, always to a listed host', () => {
  const ok: [string, string][] = [
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=10'], ['https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'],
    ['https://vimeo.com/76979871/abc1', 'https://player.vimeo.com/video/76979871?h=abc1'], ['https://www.loom.com/share/0a1b2c', 'https://www.loom.com/embed/0a1b2c'],
    ['https://www.figma.com/design/AbC123/Name?node-id=1-2', 'https://embed.figma.com/design/AbC123?node-id=1-2&embed-host=share'],
    ['https://docs.google.com/spreadsheets/d/1aBcDeFgHiJk/edit#gid=0', 'https://docs.google.com/spreadsheets/d/1aBcDeFgHiJk/preview'], ['https://drive.google.com/file/d/1aB/view', 'https://drive.google.com/file/d/1aB/preview'],
  ];
  for (const [i, o] of ok) { assert.equal(embedOf(i)?.src, o); assert.ok((EMBED_HOSTS as readonly string[]).includes(new URL(o).hostname)); }
  for (const bad of ['http://youtu.be/dQw4w9WgXcQ', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com.evil.com/embed/dQw4w9WgXcQ', 'javascript:alert(1)', 'https://www.youtube.com/watch?v="><script>', 'nada', '']) assert.equal(embedOf(bad), null, bad);
});
