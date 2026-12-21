import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';
import { fixCodeStyles } from '../src/text.ts';

let t: Ctx;
let ed: string;
before(async () => { t = await setup(); ed = await t.login('ed@example.com'); });
after(() => t.close());

describe('code + other styles (the editor cannot open such a page)', () => {
  const blocks = [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'ask_help', styles: { bold: true, code: true } }, { type: 'link', href: 'https://x.test', content: [{ type: 'text', text: 'l', styles: { italic: true, code: true } }] }, { type: 'text', text: 'ok', styles: { bold: true } }], children: [{ type: 'bulletListItem', props: {}, content: [{ type: 'text', text: 'n', styles: { code: true, underline: true } }], children: [] }] }];
  test('fixCodeStyles: code wins, everything else untouched', () => {
    const f = fixCodeStyles(blocks) as any;
    assert.deepEqual(f[0].content[0].styles, { code: true });
    assert.deepEqual(f[0].content[1].content[0].styles, { italic: true }); // a link wins over code
    assert.deepEqual(f[0].content[2].styles, { bold: true });
    assert.deepEqual(f[0].children[0].content[0].styles, { code: true });
  });
  test('stored pages are served fixed and saved fixed', async () => {
    const p = (await t.call('POST', '/api/pages', { cookie: ed, body: { parentId: null, title: 'Código' } })).body;
    await t.pool.query('update pages set content = $2 where id = $1', [p.id, JSON.stringify(blocks)]); // as imported
    const got = (await t.call('GET', `/api/pages/${p.id}`, { cookie: ed })).body;
    assert.deepEqual(got.content[0].content[0].styles, { code: true });
    const saved = (await t.call('PATCH', `/api/pages/${p.id}`, { cookie: ed, body: { version: p.version, content: blocks } })).body;
    assert.deepEqual(saved.content[0].content[0].styles, { code: true });
    assert.deepEqual((await t.pool.query('select content from pages where id = $1', [p.id])).rows[0].content[0].content[0].styles, { code: true });
  });
});
