import { createServer, type Server } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { Store } from '../../src/db/store.ts';
import { createApp } from '../../src/server/app.ts';
import type { Config } from '../../src/server/config.ts';
import type { WikiBackend } from '../../src/server/tools.ts';
import { createFakeBackend } from '../../src/server/fake-backend.ts';
import { GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL } from '../../src/auth/google.ts';

export const CLIENT_ID = 'test-google-client.apps.googleusercontent.com';
const b64 = (o: object | Buffer) => Buffer.from(o instanceof Buffer ? o : JSON.stringify(o)).toString('base64url');

/** Fake Google: JWKS + token endpoints, plus a signer for ID tokens. */
export function makeGoogle(now: () => number) {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(pair.publicKey.export({ format: 'jwk' }) as object), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, string>();
  let jwksFetches = 0;
  const mint = (claims: Record<string, unknown>, key: KeyObject = pair.privateKey) => {
    const body = {
      iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'sub-1', email: 'ana@example.com', email_verified: true,
      hd: 'example.com', iat: Math.floor(now() / 1000), exp: Math.floor(now() / 1000) + 3600, ...claims,
    };
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const data = `${head}.${b64(body)}`;
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === GOOGLE_JWKS_URL) {
      jwksFetches++;
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'public, max-age=3600' } });
    }
    if (u === GOOGLE_TOKEN_URL) {
      const code = new URLSearchParams(String(init?.body)).get('code')!;
      const id_token = codes.get(code);
      return id_token ? new Response(JSON.stringify({ id_token })) : new Response('{}', { status: 400 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return { mint, fetch, wrongKey: other.privateKey, codes, jwksFetches: () => jwksFetches };
}

export interface Harness {
  base: string;
  store: Store;
  config: Config;
  backend: ReturnType<typeof createFakeBackend>;
  google: ReturnType<typeof makeGoogle>;
  clock: { t: number };
  close(): Promise<void>;
  /** Run register -> authorize -> consent -> (fake Google) -> callback. Returns the callback response. */
  authorize(o?: { claims?: Record<string, unknown>; badNonce?: boolean; scope?: string; decision?: 'allow' | 'read'; resource?: string; idToken?: string }): Promise<Flow>;
  /** Full flow including token exchange. */
  login(o?: Parameters<Harness['authorize']>[0]): Promise<Tokens>;
  refresh(t: Tokens, refreshToken?: string): Promise<Response>;
}
export interface Flow { client_id: string; redirectUri: string; verifier: string; callback: Response; code: string | null; consentHtml: string }
export interface Tokens { access_token: string; refresh_token: string; client_id: string; redirectUri: string; scope: string }

export async function startHarness(env: Partial<Config> = {}, makeBackend?: (store: Store) => WikiBackend): Promise<Harness> {
  const clock = { t: Date.now() }; // the SDK bearer middleware reads the real clock for exp
  const now = () => clock.t;
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const config: Config = {
    baseUrl: base, port: 0, googleClientId: CLIENT_ID, googleClientSecret: 'test-secret', allowedDomain: 'example.com', wikiName: 'wiki de Acme',
    denyEmails: new Set(), adminEmails: new Set(['ana@example.com']), dataDir: ':memory:', writesEnabled: true, writesPerHour: 30,
    allowedHosts: ['localhost'], ...env,
  };
  const store = new Store(':memory:', now);
  const google = makeGoogle(now);
  const backend = (makeBackend?.(store) ?? createFakeBackend()) as ReturnType<typeof createFakeBackend>;
  server.on('request', createApp({ config, store, backend, fetch: google.fetch, now }));

  const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body) });

  const h: Harness = {
    base, store, config, backend, google, clock,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => { store.close(); r(); }); }),
    async authorize(o = {}) {
      const redirectUri = 'http://localhost:33418/callback';
      const reg = await fetch(base + '/register', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', client_name: 'Claude Code' }),
      });
      const client = (await reg.json()) as { client_id: string };
      const verifier = randomBytes(32).toString('base64url');
      const q = new URLSearchParams({
        response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state: 'client-state',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        resource: o.resource ?? `${base}/mcp`, scope: o.scope ?? 'wiki:read wiki:write',
      });
      const auth = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
      const consentHtml = await auth.text();
      const pending = /name="pending" value="([^"]+)"/.exec(consentHtml)?.[1];
      if (!pending) return { client_id: client.client_id, redirectUri, verifier, callback: auth, code: null, consentHtml };
      const consentCookie = auth.headers.get('set-cookie')?.split(';')[0] ?? '';
      const consent = await post('/consent', { pending, decision: o.decision ?? 'allow' }, { cookie: consentCookie });
      const g = new URL(consent.headers.get('location')!);
      const cookie = consent.headers.get('set-cookie')!.split(';')[0];
      const nonce = o.badNonce ? 'wrong-nonce' : g.searchParams.get('nonce')!;
      google.codes.set('google-code', o.idToken ?? google.mint({ nonce, ...o.claims }));
      const callback = await fetch(`${base}/google/callback?code=google-code&state=${g.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie } });
      const loc = callback.headers.get('location');
      return { client_id: client.client_id, redirectUri, verifier, callback, code: loc ? new URL(loc).searchParams.get('code') : null, consentHtml };
    },
    async login(o) {
      const f = await h.authorize(o);
      if (!f.code) throw new Error(`no code (status ${f.callback.status})`);
      const res = await post('/token', {
        grant_type: 'authorization_code', code: f.code, code_verifier: f.verifier, client_id: f.client_id,
        redirect_uri: f.redirectUri, resource: o?.resource ?? `${base}/mcp`,
      });
      const j = (await res.json()) as Tokens & { error?: string };
      if (!res.ok) throw new Error(`token: ${JSON.stringify(j)}`);
      return { ...j, client_id: f.client_id, redirectUri: f.redirectUri };
    },
    refresh: (t, rt) => post('/token', { grant_type: 'refresh_token', refresh_token: rt ?? t.refresh_token, client_id: t.client_id }),
  };
  return h;
}

export const mcpCall = (h: Harness, token: string | null, body: object) =>
  fetch(h.base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

let id = 0;
export async function callTool(h: Harness, token: string, name: string, args: object = {}): Promise<{ text: string; isError: boolean }> {
  const res = await mcpCall(h, token, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
  const j = (await res.json()) as any;
  if (j.error) return { text: JSON.stringify(j.error), isError: true };
  return { text: j.result.content[0].text, isError: !!j.result.isError };
}
