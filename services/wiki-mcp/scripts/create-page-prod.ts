// Create a page through a deployed server's MCP, signed in as you (Google). Usage:
//   node scripts/create-page-prod.ts <base> <authUrlFile> <folder> <title> <icon> <markdownFile>
// Opens nothing itself: the authorize URL is written to <authUrlFile>; open it in your browser.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';

const [base, urlFile, folder, title, icon, mdFile] = process.argv.slice(2);
if (!base || !urlFile || !folder || !title || !mdFile) throw new Error('usage: <base> <authUrlFile> <folder> <title> <icon> <markdownFile>');

const srv = createServer();
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const redirect = `http://127.0.0.1:${(srv.address() as { port: number }).port}/callback`;
let gotCode!: (c: string) => void;
const code = new Promise<string>((r) => (gotCode = r));
srv.on('request', (req, res) => { const u = new URL(req.url!, redirect); res.end('Listo.'); if (u.pathname === '/callback') gotCode(u.searchParams.get('code') ?? ''); });
const mem: Record<string, any> = {};
const provider: OAuthClientProvider = {
  get redirectUrl() { return redirect; },
  get clientMetadata() { return { client_name: 'Crear página (Claude)', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
  clientInformation: () => mem.client, saveClientInformation: (c) => { mem.client = c; },
  tokens: () => mem.tokens, saveTokens: (t) => { mem.tokens = t; },
  redirectToAuthorization: (u) => { writeFileSync(urlFile, u.href, { mode: 0o600 }); console.log('AUTHORIZE_URL_READY'); },
  saveCodeVerifier: (v) => { mem.verifier = v; }, codeVerifier: () => mem.verifier,
};
const mk = () => new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
const client = new Client({ name: 'create-page', version: '1' });
let transport = mk();
try { await client.connect(transport); } catch (e) {
  if (!(e instanceof UnauthorizedError)) throw e;
  await transport.finishAuth(await code);
  transport = mk();
  await client.connect(transport);
}
srv.close();

const r = await client.callTool({ name: 'crear_pagina', arguments: { carpeta: folder, titulo: title, icono: icon || undefined, markdown: readFileSync(mdFile, 'utf8') } });
console.log(r.isError ? 'ERROR' : 'OK', ((r.content as any[])?.[0]?.text ?? '').slice(0, 300));
await client.close();
process.exit(r.isError ? 1 : 0);
