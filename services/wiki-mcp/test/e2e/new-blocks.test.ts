// Against a REAL local wiki-app, same settings as databases.test.ts: a replace on a page with every new kind of block loses nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/db/store.ts';
import { WikiAppBackend } from '../../src/wikiapp/backend.ts';

const url = process.env.WIKI_APP_E2E_URL, token = process.env.WIKI_APP_E2E_TOKEN;
const who = (email: string) => ({ email, sub: email, clientId: 'c' });
const dev = who(process.env.WIKI_APP_E2E_EMAIL ?? 'dev@example.com'), reader = who('reader@example.com');

test('new blocks, calendar and comments against a real wiki-app', { skip: !url || !token }, async () => {
  const b = new WikiAppBackend({ url: url!, token: token!, store: new Store(':memory:', Date.now) });
  const api = async (method: string, path: string, body?: unknown, as = dev.email) => {
    const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${token}`, 'x-acting-user': as, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(r.ok, `${method} ${path}: ${r.status}`); return (await r.json()) as any;
  };
  const made = await b.createPage({ folder: '/', title: `e2e bloques ${Date.now()}`, markdown: '[TOC]\n\n# Uno\n\n[▶️ Insertar](https://youtu.be/dQw4w9WgXcQ)\n\ntexto', actor: dev });
  await b.db.create({ docId: made.docId, title: 'Citas', columns: [{ nombre: 'Cita', tipo: 'titulo' }, { nombre: 'Día', tipo: 'fecha' }], rows: [{ Cita: 'Una', Día: '2026-03-01' }], actor: dev });
  let p = await api('GET', `/api/pages/${made.docId}`);
  const dbId = p.content.find((x: any) => x.type === 'database').props.databaseId;
  const sync = await api('POST', '/api/synced', { pageId: made.docId, content: [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'aviso común', styles: {} }], children: [] }] });
  await api('PATCH', `/api/pages/${made.docId}`, { version: p.version, content: [...p.content, { id: 'sy', type: 'synced', props: { syncId: sync.id }, children: [] }, { id: 'li', type: 'linkedDatabase', props: { databaseId: dbId, views: '[{"id":"v","name":"Mía","type":"list"}]' }, children: [] }] });
  p = await api('GET', `/api/pages/${made.docId}`);
  assert.deepEqual(['toc', 'embed', 'database', 'synced', 'linkedDatabase'].filter((t) => !p.content.some((x: any) => x.type === t)), []);
  const read = await b.readPage({ docId: made.docId, actor: dev });
  assert.equal(read.synced![0].markdown, 'aviso común');
  await b.editPage({ docId: made.docId, markdown: read.markdown.replace('texto', 'texto nuevo'), mode: 'replace', confirm: false, maxRemovalRatio: 0.4, actor: dev });
  const after = await api('GET', `/api/pages/${made.docId}`);
  const rest = (c: any[]) => c.filter((x) => !JSON.stringify(x.content ?? '').includes('texto'));
  assert.deepEqual(rest(after.content), rest(p.content));
  assert.match(JSON.stringify(after.content), /texto nuevo/);

  const w = await b.db.edit({ id: dbId, changes: { vista: { tipo: 'calendario' } }, actor: dev });
  assert.equal((await api('GET', `/api/databases/${dbId}`)).views[0].type, 'calendar');
  assert.match(w.summary, /calendario/);

  // someone who can only read may comment; the page's editors and the admins see it
  await b.sendFeedback({ text: 'está vieja', docId: made.docId, actor: reader });
  await assert.rejects(b.sendFeedback({ text: 'x', docId: 'nope', actor: reader }));
  assert.equal((await api('GET', `/api/feedback?pageId=${made.docId}`))[0].text, 'está vieja');
  const q = `zz${Date.now()}`;
  assert.deepEqual(await b.search({ query: q, limit: 5, actor: reader }), []);
  assert.ok((await api('GET', '/api/feedback')).some((f: any) => f.kind === 'search' && f.text === q));
  assert.ok((await b.listFeedback({ actor: dev })).some((f) => f.text === q));
  await assert.rejects(b.listFeedback({ actor: reader }));
});
