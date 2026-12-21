// Real-client smoke test against a deployed server: OAuth from a bare 401 with the SDK, then read-only tools
// (no writes: production pages are never touched by this script).
// Prints the authorize URL; open it in a browser signed in to Google. Tokens stay in memory.
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { writeFileSync } from 'node:fs';

const base = process.argv[2];
if (!base) throw new Error('usage: <base> [authUrlFile]; FOLDERS="A|B" lists those folders too');
const urlFile = process.argv[3]; // optional: where to write the authorize URL for a browser to open
const srv = createServer();
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const port = (srv.address() as { port: number }).port;
const redirect = `http://127.0.0.1:${port}/callback`;
let codeResolve!: (c: string) => void;
const code = new Promise<string>((r) => (codeResolve = r));
srv.on('request', (req, res) => {
  const u = new URL(req.url!, redirect);
  res.end('Listo, puedes cerrar esta pestaña.');
  if (u.pathname === '/callback') codeResolve(u.searchParams.get('code') ?? '');
});

const mem: Record<string, any> = {};
const provider: OAuthClientProvider = {
  get redirectUrl() { return redirect; },
  get clientMetadata() { return { client_name: 'Prueba Claude (smoke)', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
  clientInformation: () => mem.client,
  saveClientInformation: (c) => { mem.client = c; },
  tokens: () => mem.tokens,
  saveTokens: (t) => { mem.tokens = t; },
  redirectToAuthorization: (u) => { console.log('AUTHORIZE_URL_READY'); if (urlFile) writeFileSync(urlFile, u.href, { mode: 0o600 }); else console.log(u.href); },
  saveCodeVerifier: (v) => { mem.verifier = v; },
  codeVerifier: () => mem.verifier,
};

const mk = () => new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
const client = new Client({ name: 'smoke', version: '1' });
let transport = mk();
try { await client.connect(transport); } catch (e) {
  if (!(e instanceof UnauthorizedError)) throw e;
  await transport.finishAuth(await code);
  transport = mk();
  await client.connect(transport);
}
srv.close();
console.log('granted scope:', mem.tokens?.scope);
const tools = await client.listTools();
console.log('tools:', tools.tools.map((t) => t.name).join(', '));
const text = (r: any) => (r.content?.[0]?.text ?? '') as string;
const s = await client.callTool({ name: 'buscar', arguments: { consulta: 'vacaciones' } });
const st = text(s); const ids = [...st.matchAll(/\(id ([A-Za-z0-9_-]+)\)/g)].map((m) => m[1]);
console.log('buscar hits:', ids.length);
console.log('buscar: isError=%s, chars=%d', !!s.isError, st.length);
const l = await client.callTool({ name: 'listar_carpeta', arguments: {} });
console.log('listar_carpeta: isError=%s, lines=%d', !!l.isError, text(l).split('\n').length);
console.log(text(l).split('\n').filter((x) => x.startsWith('[carpeta]') || x.startsWith('Carpeta')).join('\n'));
for (const ruta of process.env.FOLDERS?.split('|') ?? []) {
  const x = text(await client.callTool({ name: 'listar_carpeta', arguments: { ruta } }));
  console.log('listar %s: folders=%s, locked folders shown=%d', ruta, x.split('\n').filter((y) => y.startsWith('[carpeta]')).length, x.split('\n').filter((y) => y.includes('🔒')).length);
}
// Titles of pages moved to 🔒 (private by folder rule): none may come back from search.
for (const locked of process.env.LOCKED_TITLES?.split('|') ?? []) {
  const x = text(await client.callTool({ name: 'buscar', arguments: { consulta: locked } }));
  const titles = [...x.matchAll(/^- (.*) \(id /gm)].map((m) => m[1]);
  console.log('buscar "%s": hits=%d, exact locked title returned=%s', locked, titles.length, titles.includes(locked));
}
const h = await client.callTool({ name: 'historial', arguments: {} });
console.log('historial: isError=%s', !!h.isError);
for (const id of ids) {
  const r = await client.callTool({ name: 'leer_pagina', arguments: { docId: id } });
  if (r.isError) continue;
  const body = text(r);
  console.log('leer_pagina: ok, chars=%d', body.length);
  break;
}
await client.close();
