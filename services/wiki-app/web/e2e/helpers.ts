import { createHmac } from 'node:crypto';
import { expect, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import type { Block, Database, Page as WikiPage, Row } from '../../shared/contract.ts';

export const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3100';
export const EDITOR_EMAIL = process.env.E2E_EMAIL ?? 'e2e-editor@example.com';
export const READER_EMAIL = process.env.E2E_READER_EMAIL;
export const uniq = () => Math.random().toString(36).slice(2, 8);

export async function login(ctx: BrowserContext, email = EDITOR_EMAIL) {
  // Against production there is no dev login: mint the same signed session cookie the server issues after Google.
  const key = process.env.E2E_SESSION_KEY;
  if (key) {
    const p = Buffer.from(JSON.stringify({ email, exp: Date.now() + 3600_000 })).toString('base64url');
    const value = `${p}.${createHmac('sha256', key).update(p).digest('base64url')}`;
    await ctx.addCookies([{ name: 'kw_session', value, url: BASE, httpOnly: true, secure: BASE.startsWith('https'), sameSite: 'Lax' }]);
    return;
  }
  const r = await ctx.request.get(`/auth/dev?email=${encodeURIComponent(email)}&next=/`);
  expect(r.ok(), `dev sign-in for ${email}`).toBeTruthy();
}

async function json<T>(r: APIResponse): Promise<T> {
  if (!r.ok()) throw new Error(`${r.url()} → ${r.status()} ${await r.text()}`);
  return (await r.json()) as T;
}
const headers = { origin: new URL(BASE).origin };
export const apiGet = <T>(ctx: BrowserContext, path: string) => ctx.request.get(path).then((r) => json<T>(r));
export const apiSend = <T>(ctx: BrowserContext, method: 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown) =>
  ctx.request.fetch(path, { method, data, headers }).then((r) => json<T>(r));

export const para = (text: string): Block => ({ type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }) as Block;
export const emptyPara = (): Block => ({ type: 'paragraph', props: {}, content: [], children: [] }) as Block;

export async function createPage(ctx: BrowserContext, title: string, content: Block[] = [para('Texto inicial')]) {
  const p = await apiSend<WikiPage>(ctx, 'POST', '/api/pages', { parentId: null, title });
  return content.length ? apiSend<WikiPage>(ctx, 'PATCH', `/api/pages/${p.id}`, { version: p.version, content }) : p;
}

/** A page holding one database block; optionally with rows (by title). */
export async function createPageWithDb(ctx: BrowserContext, title: string, rowTitles: string[] = []) {
  const p = await createPage(ctx, title, [emptyPara()]);
  const db = await apiSend<Database>(ctx, 'POST', '/api/databases', { pageId: p.id });
  const page = await apiSend<WikiPage>(ctx, 'PATCH', `/api/pages/${p.id}`, { version: p.version, content: [{ type: 'database', props: { databaseId: db.id }, children: [] }, emptyPara()] });
  const titleCol = db.columns.find((c) => c.type === 'title')!;
  const rows: Row[] = [];
  for (const t of rowTitles) rows.push(await apiSend<Row>(ctx, 'POST', `/api/databases/${db.id}/rows`, { cells: { [titleCol.id]: t } }));
  return { page, db, rows, titleCol };
}

export const open = async (page: Page, id: string) => { await page.goto(`/p/${id}`); await expect(page.locator('.bn-editor').first()).toBeVisible(); };
export const saved = (page: Page) => expect(page.locator('.n-status')).toHaveText('Guardado');
export const editorBox = (page: Page) => page.locator('.bn-editor[contenteditable]').first();
