// A real MCP client login, driven only by the SDK's own auth flow (the way Claude Code / claude.ai start): bare 401 ->
// protected-resource metadata from WWW-Authenticate -> AS metadata -> dynamic registration (loopback redirect, random port)
// -> authorize -> consent -> (fake) Google -> callback -> token with `resource` -> tools/list and a buscar call.
// No AFFiNE needed: the in-memory backend is enough, this tests the OAuth surface.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { startHarness, type Harness } from '../unit/server-harness.ts';

let h: Harness;
before(async () => { h = await startHarness(); });
after(async () => { await h?.close(); });

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  s.on('error', reject);
});

class MemoryProvider implements OAuthClientProvider {
  authUrl: URL | null = null;
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  readonly stateValue = randomBytes(16).toString('hex');
  readonly redirectUrl: string;
  constructor(redirectUrl: string) { this.redirectUrl = redirectUrl; }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'Discovery test client', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'wiki:read wiki:write' };
  }
  state() { return this.stateValue; }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed) { this.info = i; }
  tokens() { return this.saved; }
  saveTokens(t: OAuthTokens) { this.saved = t; }
  redirectToAuthorization(u: URL) { this.authUrl = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

test('SDK auth flow from a bare 401 reaches tools/list and buscar', async () => {
  // 0. the bare 401 advertises where the protected-resource metadata lives
  const bare = await fetch(`${h.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
  assert.equal(bare.status, 401);
  assert.match(bare.headers.get('www-authenticate') ?? '', /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/);

  const seen: { url: string; method: string; body: string }[] = [];
  const spy: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? String(init.body) : '' });
    return fetch(url, init);
  };
  const provider = new MemoryProvider(`http://127.0.0.1:${await freePort()}/callback`);
  const connect = async () => {
    const client = new Client({ name: 'discovery-test', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), { authProvider: provider, fetch: spy });
    await client.connect(transport);
    return { client, transport };
  };

  // 1. first connect: the SDK discovers, registers, and asks us to send the user to the authorization URL
  const first = new Client({ name: 'discovery-test', version: '1' });
  const t1 = new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), { authProvider: provider, fetch: spy });
  await assert.rejects(first.connect(t1), UnauthorizedError);
  const authUrl = provider.authUrl!;
  assert.ok(authUrl, 'redirectToAuthorization was called');
  const urls = seen.map((s) => s.url);
  const iPrm = urls.findIndex((u) => u.includes('/.well-known/oauth-protected-resource'));
  const iAs = urls.findIndex((u) => u.includes('/.well-known/oauth-authorization-server'));
  assert.ok(iPrm >= 0 && iAs > iPrm, `PRM then AS metadata (saw ${urls.join(', ')})`);
  const reg = seen.find((s) => s.url.endsWith('/register'))!;
  assert.equal(reg.method, 'POST');
  assert.deepEqual(JSON.parse(reg.body).redirect_uris, [provider.redirectUrl]);
  assert.equal(authUrl.origin + authUrl.pathname, `${h.base}/authorize`);
  assert.equal(authUrl.searchParams.get('resource'), `${h.base}/mcp`);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('state'), provider.stateValue);

  // 2. the "browser": authorize -> consent page -> consent (with its cookie) -> fake Google -> callback -> loopback redirect with the code
  const auth = await fetch(authUrl, { redirect: 'manual' });
  const html = await auth.text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(pending, 'consent page rendered');
  const consent = await fetch(`${h.base}/consent`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: auth.headers.get('set-cookie')!.split(';')[0] },
    body: new URLSearchParams({ pending, decision: 'allow' }),
  });
  const google = new URL(consent.headers.get('location')!);
  h.google.codes.set('google-code', h.google.mint({ nonce: google.searchParams.get('nonce')! }));
  const callback = await fetch(`${h.base}/google/callback?code=google-code&state=${google.searchParams.get('state')}`, {
    redirect: 'manual', headers: { cookie: consent.headers.get('set-cookie')!.split(';')[0] },
  });
  const back = new URL(callback.headers.get('location')!);
  assert.equal(`${back.origin}${back.pathname}`, provider.redirectUrl);
  assert.equal(back.searchParams.get('state'), provider.stateValue);
  const code = back.searchParams.get('code')!;
  assert.ok(code);

  // 3. the client finishes the exchange (token request must carry the resource), reconnects, lists tools and searches
  await t1.finishAuth(code);
  const tokenReq = seen.find((s) => s.url.endsWith('/token'))!;
  assert.equal(new URLSearchParams(tokenReq.body).get('resource'), `${h.base}/mcp`);
  assert.ok(provider.saved?.access_token);
  const { client } = await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const t of ['buscar', 'leer_pagina', 'listar_carpeta', 'crear_pagina', 'editar_pagina']) assert.ok(tools.includes(t), t);
  const r: any = await client.callTool({ name: 'buscar', arguments: { consulta: 'prueba' } });
  assert.ok(!r.isError, JSON.stringify(r));
  assert.match(r.content[0].text, /contenido de la wiki/);
  await client.close();
});
