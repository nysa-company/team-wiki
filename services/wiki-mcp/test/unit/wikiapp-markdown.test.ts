import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocksToMarkdown, houseFormat, mergePlan, parseAppend, parseBlocks, planReplace, type Block } from '../../src/wikiapp/markdown.ts';

const roundTrip = (md: string) => blocksToMarkdown(parseBlocks(md) as Block[], () => 'Otra página');

test('round trip: every supported construct', () => {
  const md = [
    '> 📌 Para qué sirve: **ejemplo** con `código`', '',
    '# Uno', '## Dos', '### Tres', 'Texto con *cursiva*, ~~tachado~~ y [enlace](https://example.com).',
    '[Otra página](wiki:abc123) y más', '---',
    '- uno', '  - anidado', '    - más', '- [x] hecho', '- [ ] pendiente', '1. primero', '', '> una cita', '', '&nbsp;', '',
    '```ts', 'const a = 1;', '', 'a++;', '```', '',
    '| A | B |', '|---|---|', '| 1 | 2 |', '', '> ⚠️ Aviso', '> - con lista',
  ].join('\n');
  assert.equal(roundTrip(md), md);
});

test('callout emoji sets the color', () => {
  const [b] = parseBlocks('> ✅ listo') as Block[];
  assert.deepEqual(b.props, { emoji: '✅', color: 'green' });
});

test('unrepresentable blocks become tokens; untouched ones survive an edit with their json', () => {
  const img: Block = { id: 'img1', type: 'mystery', props: {}, children: [] };
  const colored: Block = { id: 'c1', type: 'paragraph', props: { textColor: 'red' }, content: [{ type: 'text', text: 'rojo', styles: {} }], children: [] };
  const toggle: Block = { id: 't1', type: 'toggleListItem', props: {}, content: [], children: [{ type: 'mystery', props: {}, children: [] }] };
  const plain: Block = { id: 'p1', type: 'paragraph', props: { textColor: 'default' }, content: [{ type: 'text', text: 'hola', styles: {} }], children: [] };
  const cur = [plain, img, colored, toggle];
  const md = blocksToMarkdown(cur);
  assert.equal(md, 'hola\n⟦bloque img1 bloque desconocido⟧\n⟦bloque c1 texto con formato⟧\n⟦bloque t1 lista desplegable⟧');
  // no-op
  assert.equal(planReplace(cur, md).noop, true);
  // change text only: tokens put the original blocks back
  const plan = planReplace(cur, md.replace('hola', 'adiós'));
  assert.equal(plan.content[1], img);
  assert.equal(plan.content[2], colored);
  assert.equal(plan.content[3], toggle);
  assert.equal((plan.content[0].content as any[])[0].text, 'adiós');
  // deleting a token removes only that block
  const del = planReplace(cur, md.replace('\n⟦bloque img1 bloque desconocido⟧', ''));
  assert.deepEqual(del.content.map((b) => b.id), ['p1', 'c1', 't1']);
  assert.ok(del.removedRatio > 0.2);
});

test('bad tokens are refused', () => {
  assert.throws(() => planReplace([], '⟦bloque nope imagen⟧'), /no corresponde/);
  const img: Block = { id: 'i', type: 'image', props: {}, children: [] };
  assert.throws(() => planReplace([img], '⟦bloque i imagen⟧\n⟦bloque i imagen⟧'), /repetido/);
  assert.throws(() => parseAppend('⟦bloque i imagen⟧'), /solo se puede usar/);
});

test('page mentions render with the title and parse back by id', () => {
  const b: Block = { type: 'paragraph', props: {}, content: [{ type: 'pageMention', props: { pageId: 'pg1' } }], children: [] };
  assert.equal(blocksToMarkdown([b], () => 'Título [x]'), '[Título x](wiki:pg1)');
  assert.equal(planReplace([b], '[Título nuevo](wiki:pg1)', () => 'Título').noop, true);
});

test('house format: blank before h2 (not the first), divider under every h2, explicit divider not doubled', () => {
  const out = houseFormat(parseAppend('## 1. A\n---\ntexto\n## 2. B\ntexto')).map((b) => b.type + (b.type === 'paragraph' && !b.content.length ? ':blank' : ''));
  assert.deepEqual(out, ['heading', 'divider', 'paragraph', 'paragraph:blank', 'heading', 'divider', 'paragraph']);
});

test('merge: their change elsewhere is kept; a collision returns null', () => {
  const mkp = (t: string): Block => ({ type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });
  const base = [mkp('a'), mkp('b'), mkp('c')];
  const plan = planReplace(base, 'a\nB\nc');
  assert.deepEqual(mergePlan(base, plan, [mkp('a'), mkp('b'), mkp('c'), mkp('d')])!.map((b) => b.content[0].text), ['a', 'B', 'c', 'd']);
  assert.equal(mergePlan(base, plan, [mkp('a'), mkp('x'), mkp('c')]), null);
});
