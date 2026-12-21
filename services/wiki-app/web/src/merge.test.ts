import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeBlocks, mergeProps, mergeValue, withIds } from './merge.ts';

const p = (id: string, text: string) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }) as never;
const texts = (bs: { content?: { text: string }[] }[] | null) => bs?.map((b) => b.content?.[0]?.text);
const base = [p('a', 'uno'), p('b', 'dos'), p('c', 'tres')];

test('disjoint edits merge', () => {
  const m = mergeBlocks(base, [p('a', 'uno LOCAL'), base[1], base[2]], [base[0], base[1], p('c', 'tres SERVER')]);
  assert.deepEqual(texts(m), ['uno LOCAL', 'dos', 'tres SERVER']);
});
test('local insert goes after its preceding block, server append stays', () => {
  const m = mergeBlocks(base, [base[0], p('n1', 'nuevo'), p('n2', 'nuevo2'), base[1], base[2]], [...base, p('s', 'servidor')]);
  assert.deepEqual(texts(m), ['uno', 'nuevo', 'nuevo2', 'dos', 'tres', 'servidor']);
  assert.deepEqual(texts(mergeBlocks(base, [p('n', 'primero'), ...base], base)), ['primero', 'uno', 'dos', 'tres']);
});
test('local delete removes an untouched block, but not one the server edited', () => {
  assert.deepEqual(texts(mergeBlocks(base, [base[0], base[2]], [...base, p('s', 'x')])), ['uno', 'tres', 'x']);
  assert.equal(mergeBlocks(base, [base[0], base[2]], [base[0], p('b', 'dos editado'), base[2]]), null);
});
test('server append with no local change returns the server list', () => {
  assert.deepEqual(texts(mergeBlocks(base, base, [...base, p('s', 'x')])), ['uno', 'dos', 'tres', 'x']);
});
test('same block changed on both sides is a conflict (unless identical)', () => {
  assert.equal(mergeBlocks(base, [p('a', 'L'), base[1], base[2]], [p('a', 'S'), base[1], base[2]]), null);
  assert.deepEqual(texts(mergeBlocks(base, [p('a', 'igual'), base[1], base[2]], [p('a', 'igual'), base[1], base[2]])), ['igual', 'dos', 'tres']);
});
test('edited here, deleted there is a conflict', () => {
  assert.equal(mergeBlocks(base, [p('a', 'L'), base[1], base[2]], [base[1], base[2]]), null);
});
test('default props and ids do not count as changes', () => {
  const sparse = { type: 'paragraph', props: {}, content: [], children: [] } as never;
  const full = { id: 'x', type: 'paragraph', props: { textColor: 'default', textAlignment: 'left' }, content: [], children: [] } as never;
  assert.deepEqual(mergeBlocks([full], [full], [{ ...(sparse as object), id: 'x' } as never, p('s', 'x')])?.length, 2);
});
test('key order does not count as a change', () => {
  const reordered = { content: [{ styles: {}, text: 'uno', type: 'text' }], children: [], props: {}, type: 'paragraph', id: 'a' } as never;
  assert.deepEqual(mergeBlocks(base, [p('a', 'L'), base[1], base[2]], [reordered, base[1], base[2]])?.length, 3);
});
test('withIds reuses ids for identical id-less server blocks', () => {
  const noIds = base.map((b: never) => { const { id: _id, ...rest } = b as { id: string }; return rest; }) as never[];
  assert.deepEqual(withIds(noIds, base).map((b) => b.id), ['a', 'b', 'c']);
});
test('ids another client invented for the same content are reconciled', () => {
  const m = mergeBlocks(base, [p('a', 'L'), base[1], base[2]], withIds([p('x1', 'uno'), p('x2', 'dos'), p('x3', 'tres'), p('s', 'fin')], base));
  assert.deepEqual(texts(m), ['L', 'dos', 'tres', 'fin']);
});
test('fields: one side changes, or both to different values', () => {
  assert.deepEqual(mergeValue('t', 't2', 't'), { v: 't2' });
  assert.deepEqual(mergeValue('t', 't', 't3'), { v: 't3' });
  assert.equal(mergeValue('t', 't2', 't3'), null);
  assert.deepEqual(mergeProps({ Estado: 'A' }, { Estado: 'B' }, { Estado: 'A', Dueño: 'x' }), { Estado: 'B', Dueño: 'x' });
  assert.equal(mergeProps({}, { Estado: 'B' }, { Estado: 'C' }), null);
});

test('blocks written through the API (no ids, no empty children/props/styles) still match the editor\'s copies', () => {
  const api = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] }) as never;
  const ed = (id: string, text: string) => ({ id, type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text, styles: {} }], children: [] }) as never;
  const b = withIds([api('uno'), api('dos'), api('tres')]);
  const ids = b.map((x) => x.id);
  const local = [ed(ids[0], 'uno LOCAL'), ed(ids[1], 'dos'), ed(ids[2], 'tres')];
  const server = withIds([api('uno'), api('dos'), api('tres OTRO'), api('agregado')], b);
  assert.deepEqual(texts(mergeBlocks(b, local, server)), ['uno LOCAL', 'dos', 'tres OTRO', 'agregado']);
});

test('column layouts merge as one top-level block (nested ids ignored)', () => {
  const col = (id: string, text: string) => ({ id, type: 'column', props: { width: 1 }, children: [p(id + 'p', text)] });
  const cols = (id: string, a: string, b: string) => ({ id, type: 'columnList', props: {}, children: [col('c1', a), col('c2', b)] }) as never;
  const b0 = [p('a', 'uno'), cols('L', 'izq', 'der')];
  const m = mergeBlocks(b0, [p('a', 'uno LOCAL'), b0[1]], [b0[0], cols('L', 'izq', 'der SERVER')]) as { type: string; children?: { children: { content: { text: string }[] }[] }[] }[];
  assert.equal(m[0].type, 'paragraph');
  assert.equal(m[1].children![1].children[0].content[0].text, 'der SERVER');
  assert.equal(mergeBlocks(b0, [b0[0], cols('L', 'izq LOCAL', 'der')], [b0[0], cols('L', 'izq', 'der SERVER')]), null);
});
