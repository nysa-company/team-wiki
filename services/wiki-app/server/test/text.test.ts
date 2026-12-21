import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blocksText, fixCodeStyles, searchTextOf } from '../src/text.ts';

const para = (text: string, styles = {}) => ({ type: 'paragraph', props: {}, content: [{ type: 'text', text, styles }], children: [] });
const columns = [{ type: 'columnList', props: {}, children: [
  { type: 'column', props: { width: 1 }, children: [para('Primera columna')] },
  { type: 'column', props: { width: 2 }, children: [para('Palabra Rebuscada Única')] },
] }];

test('search text includes text inside columns', () => {
  assert.match(blocksText(columns), /Palabra Rebuscada/);
  assert.ok(searchTextOf('Título', columns).includes('palabra rebuscada unica'));
});

test('fixCodeStyles repairs code marks inside columns', () => {
  const bad = [{ ...columns[0], children: [{ type: 'column', props: {}, children: [para('x', { code: true, bold: true })] }, columns[0].children[1]] }];
  const fixed = fixCodeStyles(bad) as any;
  assert.deepEqual(fixed[0].children[0].children[0].content[0].styles, { code: true });
});
