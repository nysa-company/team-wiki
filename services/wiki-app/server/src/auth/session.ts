import express from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.ts';
import { GoogleVerifier, buildAuthorizeUrl, exchangeCode, newVerifier } from './google.ts';
import { lang, tr } from '../../../shared/i18n.ts';

export interface Auth {
  router: express.Router;
  session(req: express.Request): { email: string } | undefined;
  /** in ALLOWED_DOMAIN and not denied (same rule as sign-in) */
  allowedEmail(email: string): boolean;
}

export const sameSecret = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export interface AuthDeps {
  config: Config;
  fetch?: typeof fetch;
  now?: () => number;
  verifier?: { verify(idToken: string, nonce: string): Promise<{ email: string }> };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function createAuth(d: AuthDeps): Auth {
  const cfg = d.config;
  const now = d.now ?? Date.now;
  const verifier = d.verifier ?? (() => {
    const v = new GoogleVerifier({ clientId: cfg.googleClientId, clientSecret: cfg.googleClientSecret, allowedDomain: cfg.allowedDomain, fetch: d.fetch, now });
    return { verify: (t: string, nonce: string) => v.verify(t, { nonce }) };
  })();

  const mac = (s: string) => createHmac('sha256', cfg.sessionKey).update(s).digest('base64url');
  const sign = (obj: object) => { const p = Buffer.from(JSON.stringify(obj)).toString('base64url'); return `${p}.${mac(p)}`; };
  const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
  const unsign = (v: string | undefined): any => {
    if (!v) return undefined;
    const i = v.lastIndexOf('.');
    if (i < 0 || !same(v.slice(i + 1), mac(v.slice(0, i)))) return undefined;
    try { return JSON.parse(Buffer.from(v.slice(0, i), 'base64url').toString()); } catch { return undefined; }
  };
  const cookie = (req: express.Request, name: string): string | undefined =>
    new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
  const setCookie = (res: express.Response, name: string, val: string, maxAge: number, path: string) =>
    res.append('Set-Cookie', `${name}=${val}; HttpOnly;${cfg.publicUrl.startsWith('https:') ? ' Secure;' : ''} SameSite=Lax; Path=${path}; Max-Age=${maxAge}`);

  /** Same rule at sign-in and on every request, so DENY_EMAILS takes effect on the next deploy. */
  const allowed = (email: string) => email.endsWith('@' + cfg.allowedDomain) && !cfg.denyEmails.has(email);
  const session = (req: express.Request) => {
    const s = unsign(cookie(req, 'kw_session'));
    return s && typeof s.email === 'string' && typeof s.exp === 'number' && s.exp > now() && allowed(s.email) ? { email: s.email as string } : undefined;
  };

  const safeNext = (next: unknown): string => {
    if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
    try { if (new URL(next, 'http://x').origin !== 'http://x') return '/'; } catch { return '/'; }
    return next.startsWith('/auth/') || next.startsWith('/api/') ? '/' : next;
  };

  const plain = (res: express.Response, status: number, msg: string, link?: [string, string]) =>
    res.status(status).type('html').send(`<!doctype html><html lang="${lang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(cfg.orgName ? tr('Wiki de {0}', cfg.orgName) : 'Wiki')}</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#222}div{max-width:28rem;padding:1rem}a{color:#2b4738}</style></head><body><div><p>${esc(msg)}</p>${link ? `<p><a href="${esc(link[0])}">${esc(link[1])}</a></p>` : ''}</div></body></html>`);

  const startSession = (res: express.Response, email: string) => setCookie(res, 'kw_session', sign({ email, exp: now() + 12 * 3600_000 }), 12 * 3600, '/');
  const redirectUri = `${cfg.publicUrl}/auth/callback`;
  const r = express.Router();
  r.use((_q, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  r.get('/login', (req, res) => {
    const st = { state: randomBytes(24).toString('base64url'), nonce: randomBytes(24).toString('base64url'), verifier: newVerifier(), next: safeNext(req.query.next), exp: now() + 600_000 };
    setCookie(res, 'kw_login', sign(st), 600, '/auth');
    res.redirect(302, buildAuthorizeUrl({ clientId: cfg.googleClientId, redirectUri, state: st.state, nonce: st.nonce, verifier: st.verifier, hd: cfg.allowedDomain }));
  });

  r.get('/callback', async (req, res) => {
    const retry: [string, string] = ['/auth/login', tr('Volver a intentar')];
    const st = unsign(cookie(req, 'kw_login'));
    setCookie(res, 'kw_login', '', 0, '/auth');
    const { state, code } = req.query;
    if (!st || st.exp < now() || typeof state !== 'string' || !same(state, String(st.state)) || typeof code !== 'string') {
      return void plain(res, 400, tr('No pudimos verificar el inicio de sesión.'), retry);
    }
    let email: string;
    try {
      const idToken = await exchangeCode({ clientId: cfg.googleClientId, clientSecret: cfg.googleClientSecret, allowedDomain: cfg.allowedDomain, fetch: d.fetch }, { code, redirectUri, verifier: st.verifier });
      email = (await verifier.verify(idToken, st.nonce)).email.toLowerCase();
    } catch {
      return void plain(res, 403, tr('No pudimos iniciar sesión con esa cuenta.'), retry);
    }
    if (!allowed(email)) return void plain(res, 403, tr('Solo cuentas @{0} pueden entrar.', cfg.allowedDomain), retry);
    startSession(res, email);
    res.redirect(302, safeNext(st.next));
  });

  r.get('/logout', (_req, res) => {
    setCookie(res, 'kw_session', '', 0, '/');
    plain(res, 200, tr('Sesión cerrada.'), ['/auth/login', tr('Volver a entrar')]);
  });

  if (cfg.authDevLogin) {
    r.get('/dev', (req, res) => {
      const email = String(req.query.email ?? '').trim().toLowerCase();
      if (!allowed(email)) return void plain(res, 403, tr('Solo cuentas @{0} pueden entrar.', cfg.allowedDomain));
      startSession(res, email);
      res.redirect(302, safeNext(req.query.next));
    });
  }

  return { router: r, session, allowedEmail: allowed };
}
