import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Clock = () => number; // epoch ms

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const randomToken = (): string => randomBytes(32).toString('base64url');

export const TTL = {
  pendingMs: 10 * 60_000,
  codeMs: 60_000,
  accessMs: 60 * 60_000,
  refreshMs: 7 * 24 * 60 * 60_000,
};

/** Who a grant belongs to and what it allows. */
export interface Grant {
  clientId: string;
  scopes: string[];
  resource: string;
  sub: string;
  email: string;
}

export interface Pending {
  id: string;
  clientId: string;
  redirectUri: string;
  clientState: string | null;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  googleState: string | null;
  googleNonce: string | null;
  googleVerifier: string | null;
  cookieHash: string | null;
  expiresAt: number;
}

export interface CodeRecord extends Grant {
  redirectUri: string;
  codeChallenge: string;
  family: string;
  expiresAt: number;
}

export interface TokenRecord extends Grant {
  family: string;
  expiresAt: number;
}

export interface AuditInput {
  email: string;
  sub: string;
  clientId: string;
  tool: string;
  docId?: string | null;
  title?: string | null;
  summary?: string | null;
  beforeRef?: string | null;
  afterRef?: string | null;
}

export interface AuditRow extends Required<{ [K in keyof AuditInput]: string }> {
  seq: number;
  time: number;
  prevHash: string;
  hash: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pending (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, client_state TEXT,
  code_challenge TEXT NOT NULL, scopes TEXT NOT NULL, resource TEXT NOT NULL,
  google_state TEXT, google_nonce TEXT, google_verifier TEXT, cookie_hash TEXT, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pending_state ON pending(google_state);
CREATE TABLE IF NOT EXISTS codes (
  hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
  scopes TEXT NOT NULL, resource TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL,
  family TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS access_tokens (
  hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scopes TEXT NOT NULL, resource TEXT NOT NULL,
  sub TEXT NOT NULL, email TEXT NOT NULL, family TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS access_family ON access_tokens(family);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scopes TEXT NOT NULL, resource TEXT NOT NULL,
  sub TEXT NOT NULL, email TEXT NOT NULL, family TEXT NOT NULL, expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS refresh_family ON refresh_tokens(family);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, email TEXT NOT NULL, sub TEXT NOT NULL,
  client_id TEXT NOT NULL, tool TEXT NOT NULL, doc_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
  before_ref TEXT NOT NULL, after_ref TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TABLE IF NOT EXISTS failures (
  email TEXT NOT NULL, tool TEXT NOT NULL, message TEXT NOT NULL, times INTEGER NOT NULL DEFAULT 1,
  first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (email, tool, message));
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS snapshots_doc ON snapshots(doc_id);
`;

const GENESIS = '0'.repeat(64);
type Row = Record<string, any>;

function auditHash(prev: string, r: Omit<AuditRow, 'seq' | 'prevHash' | 'hash'>): string {
  return sha256(
    prev + '\n' + JSON.stringify([r.time, r.email, r.sub, r.clientId, r.tool, r.docId, r.title, r.summary, r.beforeRef, r.afterRef]),
  );
}

export class Store {
  readonly db: DatabaseSync;
  readonly now: Clock;

  constructor(path: string, now: Clock = Date.now) {
    this.db = new DatabaseSync(path);
    this.now = now;
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec(SCHEMA);
  }

  static open(dataDir: string, now: Clock = Date.now): Store {
    mkdirSync(dataDir, { recursive: true });
    return new Store(join(dataDir, 'wiki-mcp.sqlite'), now);
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private get(sql: string, ...args: any[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  private run(sql: string, ...args: any[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  // ---- clients (DCR)
  countClients(): number {
    return Number(this.get('SELECT COUNT(*) AS n FROM clients')!.n);
  }
  saveClient(clientId: string, client: object): void {
    this.run('INSERT INTO clients VALUES (?,?,?)', clientId, JSON.stringify(client), this.now());
  }
  getClient<T>(clientId: string): T | undefined {
    const r = this.get('SELECT json FROM clients WHERE client_id=?', clientId);
    return r ? (JSON.parse(r.json) as T) : undefined;
  }

  // ---- pending authorizations
  createPending(p: Omit<Pending, 'id' | 'googleState' | 'googleNonce' | 'googleVerifier' | 'cookieHash' | 'expiresAt'>): string {
    const id = randomToken();
    this.run(
      'INSERT INTO pending (id,client_id,redirect_uri,client_state,code_challenge,scopes,resource,expires_at) VALUES (?,?,?,?,?,?,?,?)',
      id, p.clientId, p.redirectUri, p.clientState, p.codeChallenge, JSON.stringify(p.scopes), p.resource, this.now() + TTL.pendingMs,
    );
    return id;
  }
  private pendingFrom(r: Row | undefined): Pending | undefined {
    if (!r || r.expires_at < this.now()) return undefined;
    return {
      id: r.id, clientId: r.client_id, redirectUri: r.redirect_uri, clientState: r.client_state,
      codeChallenge: r.code_challenge, scopes: JSON.parse(r.scopes), resource: r.resource,
      googleState: r.google_state, googleNonce: r.google_nonce, googleVerifier: r.google_verifier,
      cookieHash: r.cookie_hash, expiresAt: r.expires_at,
    };
  }
  getPending(id: string): Pending | undefined {
    return this.pendingFrom(this.get('SELECT * FROM pending WHERE id=?', id));
  }
  getPendingByGoogleState(state: string): Pending | undefined {
    return this.pendingFrom(this.get('SELECT * FROM pending WHERE google_state=?', state));
  }
  setPendingGoogle(id: string, g: { state: string; nonce: string; verifier: string; cookieHash: string }): void {
    this.run('UPDATE pending SET google_state=?, google_nonce=?, google_verifier=?, cookie_hash=? WHERE id=?', g.state, g.nonce, g.verifier, g.cookieHash, id);
  }
  setPendingScopes(id: string, scopes: string[]): void {
    this.run('UPDATE pending SET scopes=? WHERE id=?', JSON.stringify(scopes), id);
  }
  deletePending(id: string): void {
    this.run('DELETE FROM pending WHERE id=?', id);
  }

  // ---- authorization codes (hashed, single use)
  createCode(c: Omit<CodeRecord, 'expiresAt' | 'family'>): { code: string; family: string } {
    const code = randomToken();
    const family = randomToken();
    this.run(
      'INSERT INTO codes (hash,client_id,redirect_uri,code_challenge,scopes,resource,sub,email,family,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      sha256(code), c.clientId, c.redirectUri, c.codeChallenge, JSON.stringify(c.scopes), c.resource, c.sub, c.email, family, this.now() + TTL.codeMs,
    );
    return { code, family };
  }
  private codeFrom(r: Row): CodeRecord {
    return {
      clientId: r.client_id, redirectUri: r.redirect_uri, codeChallenge: r.code_challenge, scopes: JSON.parse(r.scopes),
      resource: r.resource, sub: r.sub, email: r.email, family: r.family, expiresAt: r.expires_at,
    };
  }
  /** Read without consuming (used for PKCE challenge lookup). */
  peekCode(code: string): (CodeRecord & { used: boolean }) | undefined {
    const r = this.get('SELECT * FROM codes WHERE hash=?', sha256(code));
    return r && r.expires_at >= this.now() ? { ...this.codeFrom(r), used: !!r.used } : undefined;
  }
  /** Atomically consume. A second use returns 'reused' with the token family to revoke. */
  consumeCode(code: string): { status: 'ok'; record: CodeRecord } | { status: 'reused'; family: string } | { status: 'missing' } {
    return this.tx(() => {
      const r = this.get('SELECT * FROM codes WHERE hash=?', sha256(code));
      if (!r) return { status: 'missing' as const };
      if (r.used) return { status: 'reused' as const, family: r.family as string };
      if (r.expires_at < this.now()) return { status: 'missing' as const };
      this.run('UPDATE codes SET used=1 WHERE hash=?', sha256(code));
      return { status: 'ok' as const, record: this.codeFrom(r) };
    });
  }

  // ---- access + refresh tokens (hashed)
  issueTokens(g: Grant, family: string): { accessToken: string; refreshToken: string; expiresIn: number } {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const now = this.now();
    const scopes = JSON.stringify(g.scopes);
    this.tx(() => {
      this.run('INSERT INTO access_tokens VALUES (?,?,?,?,?,?,?,?)', sha256(accessToken), g.clientId, scopes, g.resource, g.sub, g.email, family, now + TTL.accessMs);
      this.run('INSERT INTO refresh_tokens VALUES (?,?,?,?,?,?,?,?,0)', sha256(refreshToken), g.clientId, scopes, g.resource, g.sub, g.email, family, now + TTL.refreshMs);
    });
    return { accessToken, refreshToken, expiresIn: TTL.accessMs / 1000 };
  }
  private tokenFrom(r: Row): TokenRecord {
    return {
      clientId: r.client_id, scopes: JSON.parse(r.scopes), resource: r.resource, sub: r.sub, email: r.email,
      family: r.family, expiresAt: r.expires_at,
    };
  }
  findAccess(token: string): TokenRecord | undefined {
    const r = this.get('SELECT * FROM access_tokens WHERE hash=?', sha256(token));
    return r ? this.tokenFrom(r) : undefined;
  }
  /** Rotate: marks the refresh token used. Reuse of a used token revokes the whole family.
   *  `check` runs before marking: if it throws, the token stays usable (a refused request must not burn it). */
  rotateRefresh(token: string, check?: (t: TokenRecord) => void): { status: 'ok'; record: TokenRecord } | { status: 'reused' | 'expired' | 'missing' } {
    return this.tx(() => {
      const r = this.get('SELECT * FROM refresh_tokens WHERE hash=?', sha256(token));
      if (!r) return { status: 'missing' as const };
      if (r.used) {
        this.revokeFamily(r.family);
        return { status: 'reused' as const };
      }
      if (r.expires_at < this.now()) return { status: 'expired' as const };
      check?.(this.tokenFrom(r));
      this.run('UPDATE refresh_tokens SET used=1 WHERE hash=?', sha256(token));
      return { status: 'ok' as const, record: this.tokenFrom(r) };
    });
  }
  revokeFamily(family: string): void {
    this.run('DELETE FROM access_tokens WHERE family=?', family);
    this.run('DELETE FROM refresh_tokens WHERE family=?', family);
  }
  /** Delete one token (access or refresh) by raw value. */
  deleteToken(token: string): void {
    const h = sha256(token);
    this.run('DELETE FROM access_tokens WHERE hash=?', h);
    this.run('DELETE FROM refresh_tokens WHERE hash=?', h);
  }
  /** Offboarding: delete every token of a user (case-insensitive email). Returns rows deleted. */
  revokeUser(email: string): number {
    const e = email.toLowerCase();
    return this.run('DELETE FROM access_tokens WHERE lower(email)=?', e) + this.run('DELETE FROM refresh_tokens WHERE lower(email)=?', e);
  }
  purgeExpired(): void {
    const now = this.now();
    for (const t of ['pending', 'codes', 'access_tokens', 'refresh_tokens']) this.run(`DELETE FROM ${t} WHERE expires_at<?`, now);
    this.run('DELETE FROM failures WHERE last_at<?', now - 30 * 86_400_000);
  }

  // ---- failed tool calls, counted per person, tool and message; kept 30 days
  logFailure(email: string, tool: string, message: string): void {
    const t = this.now();
    this.run('INSERT INTO failures (email,tool,message,first_at,last_at) VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET times=times+1, last_at=excluded.last_at', email, tool, message, t, t);
  }
  listFailures(): { email: string; tool: string; message: string; times: number; firstAt: number; lastAt: number }[] {
    return this.db.prepare('SELECT email, tool, message, times, first_at AS firstAt, last_at AS lastAt FROM failures ORDER BY last_at DESC LIMIT 200').all() as never;
  }

  // ---- audit log: append-only, hash-chained
  appendAudit(a: AuditInput): AuditRow {
    return this.tx(() => {
      const last = this.get('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1');
      const prevHash: string = last ? last.hash : GENESIS;
      const row = {
        time: this.now(), email: a.email, sub: a.sub, clientId: a.clientId, tool: a.tool,
        docId: a.docId ?? '', title: a.title ?? '', summary: a.summary ?? '', beforeRef: a.beforeRef ?? '', afterRef: a.afterRef ?? '',
      };
      const hash = auditHash(prevHash, row);
      const res = this.db.prepare(
        'INSERT INTO audit (time,email,sub,client_id,tool,doc_id,title,summary,before_ref,after_ref,prev_hash,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(row.time, row.email, row.sub, row.clientId, row.tool, row.docId, row.title, row.summary, row.beforeRef, row.afterRef, prevHash, hash);
      return { seq: Number(res.lastInsertRowid), ...row, prevHash, hash };
    });
  }
  private auditFrom(r: Row): AuditRow {
    return {
      seq: r.seq, time: r.time, email: r.email, sub: r.sub, clientId: r.client_id, tool: r.tool, docId: r.doc_id,
      title: r.title, summary: r.summary, beforeRef: r.before_ref, afterRef: r.after_ref, prevHash: r.prev_hash, hash: r.hash,
    };
  }
  getAudit(seq: number): AuditRow | undefined {
    const r = this.get('SELECT * FROM audit WHERE seq=?', seq);
    return r ? this.auditFrom(r) : undefined;
  }
  listAudit(opts: { docId?: string; limit?: number } = {}): AuditRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
    const rows = opts.docId
      ? this.db.prepare('SELECT * FROM audit WHERE doc_id=? ORDER BY seq DESC LIMIT ?').all(opts.docId, limit)
      : this.db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT ?').all(limit);
    return (rows as Row[]).map((r) => this.auditFrom(r));
  }
  /** Recompute the whole chain. Returns the first broken seq, if any. */
  verifyAudit(): { ok: true } | { ok: false; brokenAt: number } {
    let prev = GENESIS;
    for (const r of this.db.prepare('SELECT * FROM audit ORDER BY seq').all() as Row[]) {
      const a = this.auditFrom(r);
      if (a.prevHash !== prev || auditHash(prev, a) !== a.hash) return { ok: false, brokenAt: a.seq };
      prev = a.hash;
    }
    return { ok: true };
  }

  // ---- snapshots (full Yjs state before/after writes; written by the AFFiNE backend)
  saveSnapshot(docId: string, bytes: Uint8Array): number {
    return Number(this.db.prepare('INSERT INTO snapshots (doc_id,bytes,created_at) VALUES (?,?,?)').run(docId, bytes, this.now()).lastInsertRowid);
  }
  getSnapshot(id: number): { docId: string; bytes: Uint8Array } | undefined {
    const r = this.get('SELECT doc_id, bytes FROM snapshots WHERE id=?', id);
    return r ? { docId: r.doc_id, bytes: r.bytes } : undefined;
  }
}
