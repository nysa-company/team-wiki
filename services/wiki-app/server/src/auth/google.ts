import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export type Fetch = typeof fetch;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  allowedDomain: string;
  fetch?: Fetch;
  now?: () => number;
}

export const newVerifier = (): string => randomBytes(32).toString('base64url');
export const challengeS256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

export function buildAuthorizeUrl(c: { clientId: string; redirectUri: string; state: string; nonce: string; verifier: string; hd: string }): string {
  const u = new URL(GOOGLE_AUTH_URL);
  u.search = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: c.redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: c.state,
    nonce: c.nonce,
    code_challenge: challengeS256(c.verifier),
    code_challenge_method: 'S256',
    hd: c.hd, // UI hint only; the ID token claim is what we enforce
    prompt: 'select_account',
  }).toString();
  return u.href;
}

export async function exchangeCode(cfg: GoogleConfig, p: { code: string; redirectUri: string; verifier: string }): Promise<string> {
  const res = await (cfg.fetch ?? fetch)(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: p.code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: p.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: p.verifier,
    }),
  });
  if (!res.ok) throw new Error(`google token endpoint: ${res.status}`);
  const body = (await res.json()) as { id_token?: string };
  if (!body.id_token) throw new Error('google token endpoint: no id_token');
  return body.id_token;
}

export class GoogleIdentityError extends Error {}

/** Verifies Google ID tokens against Google's JWKS (cached per Cache-Control). */
export class GoogleVerifier {
  private keys = new Map<string, KeyObject>();
  private expiresAt = 0;
  private fetchedAt = 0;
  private readonly cfg: GoogleConfig;
  private readonly now: () => number;

  constructor(cfg: GoogleConfig) {
    this.cfg = cfg;
    this.now = cfg.now ?? Date.now;
  }

  private async refresh(): Promise<void> {
    const res = await (this.cfg.fetch ?? fetch)(GOOGLE_JWKS_URL);
    if (!res.ok) throw new Error(`google jwks: ${res.status}`);
    const { keys } = (await res.json()) as { keys: Array<Record<string, string>> };
    this.keys = new Map();
    for (const jwk of keys) {
      if (jwk.kty === 'RSA' && jwk.kid) this.keys.set(jwk.kid, createPublicKey({ key: jwk as any, format: 'jwk' }));
    }
    const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1];
    this.fetchedAt = this.now();
    this.expiresAt = this.fetchedAt + Math.max(60, Number(maxAge ?? 3600)) * 1000;
  }

  private async keyFor(kid: string): Promise<KeyObject | undefined> {
    if (this.now() >= this.expiresAt) await this.refresh();
    // unknown kid: Google may have rotated; refetch at most once a minute
    if (!this.keys.has(kid) && this.now() - this.fetchedAt > 60_000) await this.refresh();
    return this.keys.get(kid);
  }

  /** Returns the verified identity or throws GoogleIdentityError. */
  async verify(idToken: string, expect: { nonce: string }): Promise<{ sub: string; email: string }> {
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new GoogleIdentityError('malformed token');
    let header: any, claims: any;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    } catch {
      throw new GoogleIdentityError('malformed token');
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new GoogleIdentityError('bad alg');
    const key = await this.keyFor(header.kid);
    if (!key) throw new GoogleIdentityError('unknown key');
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) {
      throw new GoogleIdentityError('bad signature');
    }
    const nowSec = this.now() / 1000;
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw new GoogleIdentityError('bad iss');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.clientId) || (aud.length > 1 && claims.azp !== this.cfg.clientId)) throw new GoogleIdentityError('bad aud');
    if (typeof claims.exp !== 'number' || claims.exp + 60 < nowSec) throw new GoogleIdentityError('expired');
    if (claims.nonce !== expect.nonce) throw new GoogleIdentityError('bad nonce');
    if (claims.email_verified !== true) throw new GoogleIdentityError('email not verified');
    if (claims.hd !== this.cfg.allowedDomain) throw new GoogleIdentityError('wrong domain');
    if (typeof claims.sub !== 'string' || typeof claims.email !== 'string') throw new GoogleIdentityError('missing claims');
    const email = claims.email.toLowerCase();
    if (!email.endsWith('@' + this.cfg.allowedDomain)) throw new GoogleIdentityError('wrong domain');
    return { sub: claims.sub, email };
  }
}
