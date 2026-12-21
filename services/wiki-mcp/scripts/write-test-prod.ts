// Write test against a deployed server, then undo it. Usage:
//   node scripts/write-test-prod.ts <base> <authUrlFile> <existingDocId> <folderForTestPage>
// 1) creates a test page, edits it (append, no-op replace), 2) appends a line to an existing page and reverts it,
// checking the page reads back exactly as before. Prints only ids, sizes and pass/fail.
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';

const [base, urlFile, docArg, folder] = process.argv.slice(2);
let existingDoc = docArg;
if (!base || !urlFile || !docArg || !folder) throw new Error('usage: <base> <authUrlFile> <existingDocId> <folder>');

const srv = createServer();
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const redirect = `http://127.0.0.1:${(srv.address() as { port: number }).port}/callback`;
let gotCode!: (c: string) => void;
const code = new Promise<string>((r) => (gotCode = r));
srv.on('request', (req, res) => { const u = new URL(req.url!, redirect); res.end('Listo.'); if (u.pathname === '/callback') gotCode(u.searchParams.get('code') ?? ''); });
const mem: Record<string, any> = {};
const provider: OAuthClientProvider = {
  get redirectUrl() { return redirect; },
  get clientMetadata() { return { client_name: 'Prueba de escritura (Claude)', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
  clientInformation: () => mem.client, saveClientInformation: (c) => { mem.client = c; },
  tokens: () => mem.tokens, saveTokens: (t) => { mem.tokens = t; },
  redirectToAuthorization: (u) => { writeFileSync(urlFile, u.href, { mode: 0o600 }); console.log('AUTHORIZE_URL_READY'); },
  saveCodeVerifier: (v) => { mem.verifier = v; }, codeVerifier: () => mem.verifier,
};
const mk = () => new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
const client = new Client({ name: 'write-test', version: '1' });
let transport = mk();
try { await client.connect(transport); } catch (e) {
  if (!(e instanceof UnauthorizedError)) throw e;
  await transport.finishAuth(await code);
  transport = mk();
  await client.connect(transport);
}
srv.close();

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  const text = ((r.content as any[])?.[0]?.text ?? '') as string;
  return { ok: !r.isError, text };
};
/** leer_pagina output -> { title, props, markdown } (the markdown is what editar_pagina replace expects). */
const read = async (docId: string) => {
  const r = await call('leer_pagina', { docId });
  assert.ok(r.ok, `leer_pagina ${docId}: ${r.text.slice(0, 200)}`);
  const inner = r.text.replace(/^<<contenido[^\n]*\n/, '').replace(/\n<<fin>>$/, '');
  const cut = inner.indexOf('\n\n');
  const head = inner.slice(0, cut).split('\n');
  return { title: head[0].replace(/^# /, ''), props: head.slice(1), markdown: inner.slice(cut + 2) };
};
const idOf = (t: string) => t.match(/id ([A-Za-z0-9_-]+)\)/)?.[1] ?? '';
const changeOf = (h: string, docId: string, tool: string) =>
  [...h.matchAll(/^\S+ \S+ (\w+) .*\(doc ([^,]+), cambio ([^)]+)\)/gm)].find((m) => m[1] === tool && m[2] === docId)?.[3];
const step = (s: string) => console.log('OK', s);

// --- 1. a new test page
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
const title = `Prueba MCP — borrar (${stamp})`;
const md = '> 📌 Para qué sirve: página de prueba del MCP de la wiki; se borra al terminar.\n\n## 1. Contenido\n- uno\n- **dos**';
const c = await call('crear_pagina', { carpeta: folder, titulo: title, markdown: md, estado: 'Borrador', dueno: 'Claude (prueba)', icono: '🧪' });
assert.ok(c.ok, `crear_pagina: ${c.text}`);
const testId = idOf(c.text);
step(`crear_pagina -> ${testId}`);
const p1 = await read(testId);
assert.equal(p1.title, title);
assert.ok(p1.props.some((x) => x.includes('Borrador')), 'Estado property');
assert.match(p1.markdown, /Para qué sirve/);
assert.match(p1.markdown, /\*\*dos\*\*/);
step('leer_pagina returns the new page with its property');
const a = await call('editar_pagina', { docId: testId, markdown: 'línea agregada', modo: 'append' });
assert.ok(a.ok, a.text);
assert.match((await read(testId)).markdown, /línea agregada$/);
step('editar_pagina append');
const p2 = await read(testId);
const n = await call('editar_pagina', { docId: testId, markdown: p2.markdown, modo: 'replace' });
assert.ok(n.ok && /sin cambios/.test(n.text), `no-op replace: ${n.text}`);
step('editar_pagina replace with identical markdown writes nothing');
const listed = await call('listar_carpeta', { ruta: folder });
assert.ok(listed.text.includes(testId), 'new page listed in its folder');
step('listar_carpeta shows the new page');

// --- 2. an existing page: append, then revert ('auto' = first page listed in the folder)
if (existingDoc === 'auto') {
  existingDoc = listed.text.split('\n').map(idOf).find((id) => id && id !== testId) ?? '';
  assert.ok(existingDoc, 'no existing page in the folder');
}
const before = await read(existingDoc);
const e = await call('editar_pagina', { docId: existingDoc, markdown: 'Línea temporal de prueba del MCP (se revierte).', modo: 'append' });
assert.ok(e.ok, e.text);
const mid = await read(existingDoc);
assert.notEqual(mid.markdown, before.markdown);
assert.match(mid.markdown, /Línea temporal de prueba del MCP/);
step('existing page: append landed');
const h = await call('historial', { docId: existingDoc });
const change = changeOf(h.text, existingDoc, 'editar_pagina');
assert.ok(change, 'historial lists the edit with a change id');
assert.match(h.text, /@\S+ editar_pagina/);
step(`historial shows the edit by email (cambio ${change})`);
const rv = await call('revertir', { changeId: change });
assert.ok(rv.ok, `revertir: ${rv.text}`);
const after = await read(existingDoc);
assert.equal(after.title, before.title);
assert.deepEqual(after.props, before.props);
assert.equal(after.markdown, before.markdown, 'existing page reads back exactly as before');
step('revertir restored the existing page exactly (title, properties, body)');

// revert the test page edit too (exercise revert on a page the service created)
const h2 = await call('historial', { docId: testId });
const c2 = changeOf(h2.text, testId, 'editar_pagina');
assert.ok(c2);
const rv2 = await call('revertir', { changeId: c2 });
assert.ok(rv2.ok, rv2.text);
assert.equal((await read(testId)).markdown, p1.markdown);
step('revertir on the test page');
console.log('TEST_PAGE', testId);
await client.close();
