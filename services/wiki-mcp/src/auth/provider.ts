import { timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { randomToken, sha256, type Store } from '../db/store.ts';
import { GoogleIdentityError, GoogleVerifier, buildAuthorizeUrl, exchangeCode, newVerifier, type Fetch } from './google.ts';
import { LANG, tr } from '../i18n.ts';

export const SCOPES = ['wiki:read', 'wiki:write'] as const;
export const MAX_CLIENTS = 500;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface AuthConfig {
  baseUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  allowedDomain: string;
  wikiName: string;
  denyEmails: Set<string>;
}

export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** https exact match, or http on a loopback host (any port). No fragment, no userinfo. */
export function validateRedirectUri(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InvalidClientMetadataError(tr('redirect_uri invalida'));
  }
  if (u.hash || raw.includes('#')) throw new InvalidClientMetadataError(tr('redirect_uri no puede tener fragmento'));
  if (u.username || u.password) throw new InvalidClientMetadataError(tr('redirect_uri no puede tener credenciales'));
  const ok = u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  if (!ok) throw new InvalidClientMetadataError(tr('redirect_uri debe ser https o loopback http'));
  return raw;
}

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="${LANG}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
  `<style>body{font:16px system-ui,sans-serif;max-width:30rem;margin:12vh auto;padding:0 1rem;color:#222}button{font:inherit;padding:.6rem 1.2rem;margin-right:.5rem;cursor:pointer}</style>${body}</html>`;

function secure(res: Response): void {
  res.set({
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
  });
}

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class WikiOAuthProvider implements OAuthServerProvider {
  readonly store: Store;
  readonly cfg: AuthConfig;
  readonly google: GoogleVerifier;
  private readonly fetch?: Fetch;
  readonly resource: string;
  readonly skipLocalPkceValidation = false;

  constructor(opts: { store: Store; config: AuthConfig; fetch?: Fetch }) {
    this.store = opts.store;
    this.cfg = opts.config;
    this.fetch = opts.fetch;
    this.resource = `${opts.config.baseUrl}/mcp`;
    this.google = new GoogleVerifier({
      clientId: opts.config.googleClientId, clientSecret: opts.config.googleClientSecret,
      allowedDomain: opts.config.allowedDomain, fetch: opts.fetch, now: opts.store.now,
    });
  }

  /** Allow-list: domain + deny list. Checked at login, on every token verification and every refresh. */
  isAllowed(email: string): boolean {
    const e = email.toLowerCase();
    return e.endsWith('@' + this.cfg.allowedDomain) && !this.cfg.denyEmails.has(e);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const store = this.store;
    return {
      getClient: (id) => store.getClient<OAuthClientInformationFull>(id),
      registerClient: (c) => {
        if (store.countClients() >= MAX_CLIENTS) throw new InvalidClientMetadataError(tr('demasiados clientes registrados'));
        const uris = c.redirect_uris.map(String);
        if (!uris.length || uris.length > 10) throw new InvalidClientMetadataError(tr('redirect_uris invalido'));
        uris.forEach(validateRedirectUri);
        // Keep only what we use; drop logo/jwks/client/tos/policy URIs and software statements.
        const full = {
          redirect_uris: uris,
          token_endpoint_auth_method: c.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          client_name: String(c.client_name ?? tr('Cliente MCP')).replace(/[\u0000-\u001f]/g, '').slice(0, 80) || tr('Cliente MCP'),
          scope: SCOPES.join(' '),
          client_id: (c as any).client_id as string,
          client_id_issued_at: (c as any).client_id_issued_at as number,
          client_secret: c.token_endpoint_auth_method === 'client_secret_post' ? (c as any).client_secret : undefined,
          client_secret_expires_at: c.token_endpoint_auth_method === 'client_secret_post' ? (c as any).client_secret_expires_at : undefined,
        };
        store.saveClient(full.client_id, full);
        return full as OAuthClientInformationFull;
      },
    };
  }

  // ---- /authorize -> consent page
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && params.resource.href !== this.resource) throw new InvalidTargetError(tr('resource no coincide con este servidor'));
    if (params.scopes?.some((s) => !(SCOPES as readonly string[]).includes(s))) throw new InvalidScopeError(tr('scope no soportado'));
    // Read+write unless the person picks "read only" on the consent page: real clients request only the scope in
    // the 401 challenge (wiki:read), so params.scopes says nothing about what the person wants.
    const scopes = [...SCOPES];
    this.store.purgeExpired();
    const id = this.store.createPending({
      clientId: client.client_id, redirectUri: params.redirectUri, clientState: params.state ?? null,
      codeChallenge: params.codeChallenge, scopes, resource: this.resource,
    });
    secure(res);
    // The pending id travels in a SameSite=Strict cookie too, so a cross-site page can't POST /consent for a
    // pending request it created itself (confused deputy: victim's Google session, attacker's redirect_uri).
    const secureCookie = this.cfg.baseUrl.startsWith('https:') ? '; Secure' : '';
    res.append('Set-Cookie', `kwm_consent=${id}; HttpOnly; SameSite=Strict; Path=/consent; Max-Age=600${secureCookie}`);
    res.type('html').send(
      page(tr('Conectar a la {0}', this.cfg.wikiName),
        `<h1>${esc(tr('Conectar {0} a la {1}', client.client_name ?? tr('Cliente MCP'), this.cfg.wikiName))}</h1>` +
        `<p>${esc(tr('Esta aplicación podrá leer y editar la {0} con tu cuenta @{1}. Cada cambio queda registrado a tu nombre.', this.cfg.wikiName, this.cfg.allowedDomain))}</p>` +
        `<p>${tr('Después de iniciar sesión volverás a {0}. Si no reconoces ese sitio, cancela.', `<b>${esc(new URL(params.redirectUri).host)}</b>`)}</p>` +
        `<form method="post" action="/consent"><input type="hidden" name="pending" value="${esc(id)}">` +
        `<button name="decision" value="allow">${tr('Continuar con Google')}</button><button name="decision" value="read">${tr('Conectar solo para leer')}</button><button name="decision" value="deny">${tr('Cancelar')}</button></form>`),
    );
  }

  /** Routes the SDK router doesn't provide: consent submit and Google callback. Mount before mcpAuthRouter. */
  router(): express.Router {
    const r = express.Router();
    r.post('/consent', express.urlencoded({ extended: false, limit: '10kb' }), (req, res) => this.consent(req, res));
    r.get('/google/callback', (req, res) => this.callback(req, res).catch(() => this.fail(res, 500, tr('Error interno.'))));
    return r;
  }

  private fail(res: Response, status: number, msg: string): void {
    secure(res);
    res.status(status).type('html').send(page('Error', `<h1>${tr('No se pudo conectar')}</h1><p>${esc(msg)}</p>`));
  }

  private redirectToClient(res: Response, p: { redirectUri: string; clientState: string | null }, q: Record<string, string>): void {
    const u = new URL(p.redirectUri);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    if (p.clientState) u.searchParams.set('state', p.clientState);
    res.redirect(302, u.href);
  }

  private consent(req: Request, res: Response): void {
    const id = String(req.body?.pending ?? '');
    const cookieId = /(?:^|;\s*)kwm_consent=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const p = id && cookieId === id ? this.store.getPending(id) : undefined;
    if (!p) return this.fail(res, 400, tr('La solicitud expiró. Vuelve a empezar desde tu aplicación.'));
    if (req.body?.decision === 'read') this.store.setPendingScopes(p.id, ['wiki:read']);
    else if (req.body?.decision !== 'allow') {
      this.store.deletePending(p.id);
      return this.redirectToClient(res, p, { error: 'access_denied' });
    }
    const g = { state: randomToken(), nonce: randomToken(), verifier: newVerifier(), cookie: randomToken() };
    this.store.setPendingGoogle(p.id, { state: g.state, nonce: g.nonce, verifier: g.verifier, cookieHash: sha256(g.cookie) });
    const secureCookie = this.cfg.baseUrl.startsWith('https:') ? '; Secure' : '';
    // Binds the Google round trip to this browser (login CSRF).
    res.append('Set-Cookie', `kwm_login=${g.cookie}; HttpOnly; SameSite=Lax; Path=/google; Max-Age=600${secureCookie}`);
    res.set('Cache-Control', 'no-store');
    res.redirect(302, buildAuthorizeUrl({
      clientId: this.cfg.googleClientId, redirectUri: `${this.cfg.baseUrl}/google/callback`,
      state: g.state, nonce: g.nonce, verifier: g.verifier, hd: this.cfg.allowedDomain,
    }));
  }

  private async callback(req: Request, res: Response): Promise<void> {
    const state = String(req.query.state ?? '');
    const p = state ? this.store.getPendingByGoogleState(state) : undefined;
    const cookie = /(?:^|;\s*)kwm_login=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!p || !p.cookieHash || !cookie || !sameHash(sha256(cookie), p.cookieHash)) {
      return this.fail(res, 400, tr('La solicitud expiró o no corresponde a este navegador. Vuelve a empezar.'));
    }
    this.store.deletePending(p.id); // single use
    if (req.query.error || typeof req.query.code !== 'string') return this.redirectToClient(res, p, { error: 'access_denied' });
    let who: { sub: string; email: string };
    try {
      const idToken = await exchangeCode(
        { clientId: this.cfg.googleClientId, clientSecret: this.cfg.googleClientSecret, allowedDomain: this.cfg.allowedDomain, fetch: this.fetch },
        { code: req.query.code, redirectUri: `${this.cfg.baseUrl}/google/callback`, verifier: p.googleVerifier! },
      );
      who = await this.google.verify(idToken, { nonce: p.googleNonce! });
    } catch (e) {
      return this.fail(res, e instanceof GoogleIdentityError ? 403 : 502, tr('Solo cuentas @{0} pueden conectarse.', this.cfg.allowedDomain));
    }
    if (!this.isAllowed(who.email)) return this.fail(res, 403, tr('Tu cuenta no tiene acceso a la wiki.'));
    const { code } = this.store.createCode({
      clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, scopes: p.scopes,
      resource: p.resource, sub: who.sub, email: who.email,
    });
    res.set('Cache-Control', 'no-store');
    this.redirectToClient(res, p, { code });
  }

  // ---- /token
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.store.peekCode(code);
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError(tr('codigo invalido'));
    if (c.used) {
      this.store.revokeFamily(c.family); // replay: kill anything minted from this code
      throw new InvalidGrantError(tr('codigo ya usado'));
    }
    return c.codeChallenge;
  }

  private tokens(g: { clientId: string; scopes: string[]; resource: string; sub: string; email: string }, family: string): OAuthTokens {
    const t = this.store.issueTokens(g, family);
    return { access_token: t.accessToken, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refreshToken, scope: g.scopes.join(' ') };
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _v?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const r = this.store.consumeCode(code);
    if (r.status === 'reused') {
      this.store.revokeFamily(r.family); // code replay: kill anything minted from it
      throw new InvalidGrantError(tr('codigo ya usado'));
    }
    if (r.status !== 'ok') throw new InvalidGrantError(tr('codigo invalido'));
    const c = r.record;
    if (c.clientId !== client.client_id) throw new InvalidGrantError(tr('codigo invalido'));
    if (redirectUri !== c.redirectUri) throw new InvalidGrantError(tr('redirect_uri no coincide'));
    if (resource && resource.href !== c.resource) throw new InvalidTargetError(tr('resource no coincide'));
    if (!this.isAllowed(c.email)) throw new InvalidGrantError(tr('cuenta sin acceso'));
    return this.tokens(c, c.family);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    // Scope/resource mistakes by the rightful client are refused without burning the token; a foreign client still revokes the family below.
    const r = this.store.rotateRefresh(refreshToken, (t) => {
      if (t.clientId !== client.client_id) return;
      if (scopes?.length && !scopes.every((s) => t.scopes.includes(s))) throw new InvalidScopeError(tr('scope fuera de lo concedido'));
      if (resource && resource.href !== t.resource) throw new InvalidTargetError(tr('resource no coincide'));
    });
    if (r.status !== 'ok') throw new InvalidGrantError(tr('refresh token invalido'));
    const t = r.record;
    if (t.clientId !== client.client_id) {
      this.store.revokeFamily(t.family);
      throw new InvalidGrantError(tr('refresh token invalido'));
    }
    if (!this.isAllowed(t.email)) {
      this.store.revokeFamily(t.family);
      throw new InvalidGrantError(tr('cuenta sin acceso'));
    }
    return this.tokens({ ...t, scopes: scopes?.length ? scopes : t.scopes }, t.family);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.store.findAccess(token);
    if (!t || t.expiresAt < this.store.now()) throw new InvalidTokenError(tr('token invalido o vencido'));
    if (t.resource !== this.resource) throw new InvalidTokenError(tr('token no emitido para este recurso'));
    if (!this.isAllowed(t.email)) throw new InvalidTokenError(tr('cuenta sin acceso'));
    return {
      token, clientId: t.clientId, scopes: t.scopes, expiresAt: Math.floor(t.expiresAt / 1000),
      resource: new URL(t.resource), extra: { sub: t.sub, email: t.email },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, req: OAuthTokenRevocationRequest): Promise<void> {
    const t = this.store.findAccess(req.token);
    if (!t || t.clientId === client.client_id) this.store.deleteToken(req.token);
  }
}
