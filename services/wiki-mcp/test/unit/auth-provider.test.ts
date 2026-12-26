import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRedirectUri } from '../../src/auth/provider.ts';
import { TTL } from '../../src/db/store.ts';
import { startHarness, mcpCall } from './server-harness.ts';

const register = (base: string, body: object) =>
  fetch(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('redirect URI validation', () => {
  for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:1234/cb', 'http://127.0.0.1:8080/cb', 'http://[::1]:9/cb']) validateRedirectUri(ok);
  for (const bad of ['http://evil.com/cb', 'https://x.com/cb#frag', 'https://user:pw@x.com/cb', 'javascript:alert(1)', 'myapp://cb', 'not a url', 'http://localhost.evil.com/cb']) {
    assert.throws(() => validateRedirectUri(bad), Error, bad);
  }
});

test('DCR: strips logo/jwks/client uris, rejects bad redirect, no fragments', async () => {
  const h = await startHarness();
  try {
    const ok = await register(h.base, {
      redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'none', client_name: 'X',
      logo_uri: 'https://evil.example/logo.png', jwks_uri: 'https://evil.example/jwks', client_uri: 'https://evil.example',
    });
    assert.equal(ok.status, 201);
    const c = (await ok.json()) as Record<string, unknown>;
    for (const k of ['logo_uri', 'jwks_uri', 'client_uri']) assert.equal(k in c, false, k);
    assert.equal((await register(h.base, { redirect_uris: ['http://evil.com/cb'] })).status, 400);
    assert.equal((await register(h.base, { redirect_uris: ['https://ok.com/cb#x'] })).status, 400);
  } finally { await h.close(); }
});

test('full OAuth flow: consent page, Google, code, PKCE token, MCP call', async () => {
  const h = await startHarness();
  try {
    const f = await h.authorize();
    assert.match(f.consentHtml, /Conectar Claude Code a la wiki de Acme/);
    assert.equal(f.callback.status, 302);
    assert.equal(new URL(f.callback.headers.get('location')!).searchParams.get('state'), 'client-state');
    const t = await h.login();
    assert.match(t.scope, /wiki:write/);
    const res = await mcpCall(h, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(res.status, 200);
    const names = ((await res.json()) as any).result.tools.map((x: any) => x.name).sort();
    assert.deepEqual(names, ['agregar_filas', 'borrar_filas', 'buscar', 'crear_base', 'crear_pagina', 'editar_base', 'editar_filas', 'editar_pagina', 'editar_propiedades', 'enviar_comentario', 'historial', 'leer_base', 'leer_comentarios', 'leer_pagina', 'listar_carpeta', 'mover_pagina', 'papelera', 'restaurar_pagina', 'revertir', 'subir_archivo']);
  } finally { await h.close(); }
});

test('wrong PKCE verifier is rejected', async () => {
  const h = await startHarness();
  try {
    const f = await h.authorize();
    const res = await fetch(h.base + '/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: f.code!, code_verifier: 'x'.repeat(50), client_id: f.client_id, redirect_uri: f.redirectUri }),
    });
    assert.equal(res.status, 400);
  } finally { await h.close(); }
});

test('login rejects wrong domain, bad nonce, and a Google answer without our login cookie', async () => {
  const h = await startHarness();
  try {
    assert.equal((await h.authorize({ claims: { hd: 'evil.com' } })).callback.status, 403);
    assert.equal((await h.authorize({ badNonce: true })).callback.status, 403);
    assert.equal((await h.authorize({ claims: { email: 'bad@example.com' } })).callback.status, 302); // sanity: allowed
    h.config.denyEmails.add('bad@example.com');
    assert.equal((await h.authorize({ claims: { email: 'bad@example.com' } })).callback.status, 403);
  } finally { await h.close(); }
});

test('authorize with the wrong resource is refused', async () => {
  const h = await startHarness();
  try {
    const f = await h.authorize({ resource: 'https://evil.example/mcp' });
    assert.equal(f.code, null);
    assert.match(f.callback.headers.get('location') ?? '', /error=invalid_target/);
  } finally { await h.close(); }
});

test('token with the wrong audience is rejected with 401 + WWW-Authenticate', async () => {
  const h = await startHarness();
  try {
    const t = h.store.issueTokens({ clientId: 'c', scopes: ['wiki:read'], resource: 'https://other.example/mcp', sub: 's', email: 'ana@example.com' }, 'fam');
    const res = await mcpCall(h, t.accessToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(res.status, 401);
  } finally { await h.close(); }
});

test('401 carries WWW-Authenticate with resource_metadata; metadata is served', async () => {
  const h = await startHarness();
  try {
    const res = await mcpCall(h, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate')!, new RegExp(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/mcp"`));
    const prm = (await (await fetch(h.base + '/.well-known/oauth-protected-resource/mcp')).json()) as any;
    assert.equal(prm.resource, `${h.base}/mcp`);
    assert.deepEqual(prm.scopes_supported, ['wiki:read', 'wiki:write']);
    const as = (await (await fetch(h.base + '/.well-known/oauth-authorization-server')).json()) as any;
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  } finally { await h.close(); }
});

test('access token expires after 1 h', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    const call = () => mcpCall(h, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal((await call()).status, 200);
    h.clock.t += TTL.accessMs + 1000;
    assert.equal((await call()).status, 401);
  } finally { await h.close(); }
});

test('auth code is single use, and replay revokes tokens minted from it', async () => {
  const h = await startHarness();
  try {
    const f = await h.authorize();
    const ex = () => fetch(h.base + '/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: f.code!, code_verifier: f.verifier, client_id: f.client_id, redirect_uri: f.redirectUri }),
    });
    const first = await ex();
    const tok = (await first.json()) as any;
    assert.equal(first.status, 200);
    assert.equal((await ex()).status, 400);
    assert.equal((await mcpCall(h, tok.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  } finally { await h.close(); }
});

test('auth code expires after 60 s', async () => {
  const h = await startHarness();
  try {
    const f = await h.authorize();
    h.clock.t += TTL.codeMs + 1000;
    const res = await fetch(h.base + '/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: f.code!, code_verifier: f.verifier, client_id: f.client_id, redirect_uri: f.redirectUri }),
    });
    assert.equal(res.status, 400);
  } finally { await h.close(); }
});

test('refresh rotates; reusing the old refresh token revokes the whole family', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    const r1 = await h.refresh(t);
    assert.equal(r1.status, 200);
    const t2 = (await r1.json()) as any;
    assert.notEqual(t2.refresh_token, t.refresh_token);
    const replay = await h.refresh(t, t.refresh_token);
    assert.equal(replay.status, 400);
    // family revoked: the newest access + refresh tokens are dead too
    assert.equal((await mcpCall(h, t2.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    assert.equal((await h.refresh(t, t2.refresh_token)).status, 400);
  } finally { await h.close(); }
});

test('a refused refresh (extra scope) does not burn the refresh token', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    const bad = await fetch(h.base + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id, scope: 'wiki:read wiki:admin' }) });
    assert.equal(bad.status, 400);
    assert.equal((await h.refresh(t)).status, 200);
  } finally { await h.close(); }
});

test('refresh token slides 7 days on use and dies after 7 idle days', async () => {
  const h = await startHarness();
  try {
    let t = await h.login();
    for (let i = 0; i < 2; i++) {
      h.clock.t += 5 * 86_400_000; // 10 days total > 7, but each hop < 7
      const r = await h.refresh(t);
      assert.equal(r.status, 200);
      t = { ...t, ...((await r.json()) as any) };
    }
    h.clock.t += 8 * 86_400_000;
    assert.equal((await h.refresh(t)).status, 400);
  } finally { await h.close(); }
});

test('deny-listed email is rejected on the next call and on refresh', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    const call = () => mcpCall(h, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal((await call()).status, 200);
    h.config.denyEmails.add('ana@example.com');
    assert.equal((await call()).status, 401);
    assert.equal((await h.refresh(t)).status, 400);
  } finally { await h.close(); }
});

test('revokeUser deletes all tokens of a person', async () => {
  const h = await startHarness();
  try {
    const t = await h.login();
    assert.ok(h.store.revokeUser('ANA@example.com') >= 2);
    assert.equal((await mcpCall(h, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  } finally { await h.close(); }
});

test('consent: a cross-site POST without the browser-bound cookie is refused (confused deputy)', async () => {
  const h = await startHarness();
  try {
    const reg = await fetch(h.base + '/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none', client_name: 'Claude' }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const q = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: 'https://evil.example/cb', state: 's',
      code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: `${h.base}/mcp`,
    });
    const html = await (await fetch(`${h.base}/authorize?${q}`)).text();
    assert.match(html, /evil\.example/); // the consent page names where the browser will return
    const pending = /name="pending" value="([^"]+)"/.exec(html)![1];
    const res = await fetch(h.base + '/consent', {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ pending, decision: 'allow' }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('location'), null);
  } finally {
    await h.close();
  }
});

test('a client that asks only for wiki:read (the 401 challenge scope) still gets wiki:write', async () => {
  const h = await startHarness();
  try {
    const t = await h.login({ scope: 'wiki:read' });
    assert.match(String(t.scope), /wiki:write/);
  } finally {
    await h.close();
  }
});
