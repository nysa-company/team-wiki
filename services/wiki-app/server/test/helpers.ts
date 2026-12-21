process.env.VERSION_SNAPSHOT_MS ??= '0';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { migrate } from '../src/db/migrate.ts';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:dev@localhost:5433/wikiapp';

export interface Ctx {
  base: string;
  pool: pg.Pool;
  config: Config;
  webDist: string;
  /** signs in through /auth/dev and returns the Cookie header value */
  login(email: string): Promise<string>;
  call(method: string, path: string, o?: { cookie?: string; body?: unknown; raw?: Buffer; type?: string; origin?: string | null }): Promise<{ status: number; body: any; headers: Headers; bytes: Buffer }>;
  close(): Promise<void>;
}

export async function setup(over: Partial<Config> = {}, fetchImpl?: typeof fetch): Promise<Ctx> {
  const schema = 't_' + randomBytes(6).toString('hex');
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query('create extension if not exists pg_trgm').catch(() => {});
  await admin.query(`create schema ${schema}`);
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema},public`, max: 4 });
  await migrate(pool);

  const webDist = mkdtempSync(join(tmpdir(), 'wiki-dist-'));
  mkdirSync(join(webDist, 'assets'));
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(webDist, 'assets', 'a.js'), 'console.log(1)');

  let handler: (req: any, res: any) => void = () => {};
  const server: Server = createServer((q, s) => handler(q, s));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config: Config = {
    port: 0, publicUrl: base, origin: base, databaseUrl: DATABASE_URL, googleClientId: 'cid', googleClientSecret: 'secret',
    allowedDomain: 'example.com', orgName: 'Acme', defaultLang: 'es', denyEmails: new Set(['bad@example.com']), sessionKey: 'k'.repeat(40),
    adminEmails: new Set(['admin@example.com']), editorEmails: new Set(['ed@example.com']), editorAll: false, mcpServiceToken: null, authDevLogin: true, webDist, ...over,
  };
  handler = createApp({ config, pool, fetch: fetchImpl });

  const call: Ctx['call'] = async (method, path, o = {}) => {
    const headers: Record<string, string> = {};
    if (o.cookie) headers.cookie = o.cookie;
    if (o.origin !== null && method !== 'GET') headers.origin = o.origin ?? base;
    let body: BodyInit | undefined;
    if (o.raw) { body = new Uint8Array(o.raw); headers['content-type'] = o.type ?? 'application/octet-stream'; }
    else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['content-type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = bytes.toString('utf8');
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: parsed, headers: res.headers, bytes };
  };
  const login: Ctx['login'] = async (email) => {
    const r = await call('GET', `/auth/dev?email=${encodeURIComponent(email)}`);
    const c = r.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    if (!c) throw new Error(`login failed for ${email}: ${r.status}`);
    return c;
  };
  return {
    base, pool, config, webDist, login, call,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    },
  };
}
