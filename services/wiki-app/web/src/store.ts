import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { Crumb, Settings, TreeItem } from '../../shared/contract.ts';
import { ApiError, getTree, takeKeepaliveDropped } from './api';
import { lang, tr, trAny } from '../../shared/i18n.ts';

// ── tree store (module level so editor-rendered components such as page mentions can read it) ──
let tree: TreeItem[] = [];
let flat = new Map<string, { item: TreeItem; parentId: string | null; path: string }>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
function index(items: TreeItem[], parentId: string | null, path: string, out: typeof flat) {
  for (const it of items) { out.set(it.id, { item: it, parentId, path }); index(it.children, it.id, path ? `${path} / ${it.title || tr('Sin título')}` : it.title || tr('Sin título'), out); }
}
export function setTree(t: TreeItem[]) { tree = t; flat = new Map(); index(t, null, '', flat); emit(); }
export async function refreshTree() { try { setTree(await getTree()); } catch (e) { if (!(e instanceof ApiError)) throw e; } }
export function patchTreeItem(id: string, p: { title?: string; icon?: string }) {
  const walk = (items: TreeItem[]): TreeItem[] => items.map((i) => (i.id === id ? { ...i, ...p, children: i.children } : { ...i, children: walk(i.children) }));
  setTree(walk(tree));
}
export const lookupPage = (id: string) => flat.get(id);
export const siblingsOf = (parentId: string | null): TreeItem[] => (parentId ? flat.get(parentId)?.item.children ?? [] : tree);
export const parentIdOf = (id: string) => flat.get(id)?.parentId ?? null;
export function useTree() { return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => tree); }
export function usePageInfo(id: string) { useTree(); return flat.get(id)?.item; }
export const allPages = () => [...flat.values()].map((v) => ({ id: v.item.id, title: v.item.title, icon: v.item.icon, path: v.path }));
export function ancestorsOf(id: string): string[] { const out: string[] = []; let p = flat.get(id)?.parentId; while (p) { out.push(p); p = flat.get(p)?.parentId; } return out; }

// ── navigation outside React tree ──
let nav: (to: string) => void = (to) => { window.location.href = to; };
export const setNavigator = (f: (to: string) => void) => { nav = f; };
export const navigateTo = (to: string) => nav(to);

// ── toasts ──
export type ToastData = { id: number; text: string; action?: { label: string; run: () => void; ms?: number } } | null;
let toast: ToastData = null; const tsubs = new Set<() => void>();
export function showToast(text: string, action?: { label: string; run: () => void; ms?: number }) { toast = { id: Date.now(), text, action }; tsubs.forEach((f) => f()); }
export function hideToast() { toast = null; tsubs.forEach((f) => f()); }
export const useToast = () => useSyncExternalStore((f) => { tsubs.add(f); return () => tsubs.delete(f); }, () => toast);
export const showSessionToast = () => showToast(tr('Tu sesión expiró. Inicia sesión en otra pestaña y tus cambios se guardan aquí.'), { label: tr('Iniciar sesión'), run: () => { window.open('/auth/login?next=/', '_blank'); } });
/** Runs a write that is not queued by a Saver; while the session is expired it keeps the change and retries every 4 s. */
export async function retryOnExpired<T>(fn: () => Promise<T>): Promise<T> {
  for (;;) {
    try { return await fn(); } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) throw e;
      showSessionToast(); await new Promise((r) => setTimeout(r, 4000));
    }
  }
}
export const CONFLICT_TEXT = tr('Alguien más editó esta página. Recarga para ver su versión.');

// ── app-level context ──
export type Me = { email: string; role?: 'reader' | 'editor' | 'admin'; canEdit: boolean; isAdmin?: boolean; homePageId: string | null; orgName: string; domain: string; settings: Settings };
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';
export const MeCtx = createContext<Me>({ email: '', canEdit: false, isAdmin: false, homePageId: null, orgName: '', domain: '', settings: { homePageId: null, archivePageId: null, labels: {} } });
/** Set by App: reload /api/me after a settings change. */
let reloadMe = () => {};
export const setMeReloader = (f: () => void) => { reloadMe = f; };
export const refreshMe = () => reloadMe();
/** Shown name of a built-in property key or state: the workspace's own name, else the translated one. */
export const useLabel = () => { const { labels } = useMe().settings; return (k: string) => labels[k] ?? trAny(k); };
export const isRestricted = (id: string) => !!(lookupPage(id)?.item as { restricted?: boolean } | undefined)?.restricted;
export const useMe = () => useContext(MeCtx);
export const useWikiName = () => { const { orgName } = useMe(); return orgName ? tr('Wiki de {0}', orgName) : 'Wiki'; };
export type PageOptions = { template: boolean; fullWidth: boolean };
export type PageMenu = PageOptions & { editable: boolean; toggle: (k: keyof PageOptions) => void };
export type Chrome = { crumbs: Crumb[]; title: string; icon: string; status: SaveStatus; setStatus: (s: SaveStatus) => void; setCrumbs: (c: Crumb[], title: string, icon: string) => void; setPageMenu: (m: PageMenu | null) => void };
export const ChromeCtx = createContext<Chrome>({ crumbs: [], title: '', icon: '', status: 'idle', setStatus: () => {}, setCrumbs: () => {}, setPageMenu: () => {} });
export const useChrome = () => useContext(ChromeCtx);

// ── debounced, sequential, version-aware saver ──
type Thunk = unknown | (() => unknown);
const savers = new Set<Saver>();
export class Saver {
  private pending: Record<string, Thunk> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<void> | null = null;
  stopped = false;
  private send: (patch: Record<string, unknown>, version: number, keepalive: boolean) => Promise<{ version: number }>;
  version: number;
  private onStatus: (s: SaveStatus) => void;
  private onConflict: () => void;
  private delay: number;
  /** Page saves: try to merge the other writer's version into the editor. true = merged (the save is retried on top of it), false = true conflict. */
  resolve?: (current: Record<string, unknown> & { version: number }, patch: Record<string, unknown>) => boolean;
  constructor(send: Saver['send'], version: number, onStatus: (s: SaveStatus) => void, onConflict: () => void, delay = 800) {
    this.send = send; this.version = version; this.onStatus = onStatus; this.onConflict = onConflict; this.delay = delay;
    savers.add(this);
  }
  queue(p: Record<string, Thunk>) {
    if (this.stopped) return;
    this.pending = { ...this.pending, ...p };
    this.onStatus('saving');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }
  get hasPending() { return !!this.pending; }
  get dirty() { return !!this.pending || !!this.inflight; }
  async flush(keepalive = false): Promise<void> {
    clearTimeout(this.timer);
    while (this.inflight) await this.inflight;
    if (!this.pending || this.stopped) return;
    const raw = this.pending; this.pending = null;
    let failed = false;
    const patch = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'function' ? (v as () => unknown)() : v]));
    this.inflight = (async () => {
      try {
        const r = await this.send(patch, this.version, keepalive);
        this.version = r.version;
        if (!this.pending) this.onStatus('saved');
      } catch (e) {
        const cur = e instanceof ApiError && e.conflict ? (e.body?.current as Parameters<NonNullable<Saver['resolve']>>[0] | undefined) : undefined;
        if (cur && this.resolve?.(cur, patch)) { this.version = cur.version; this.pending = { ...raw, ...this.pending }; }
        else if (e instanceof ApiError && e.conflict) { this.stopped = true; this.pending = null; this.onStatus('error'); this.onConflict(); }
        else {
          failed = true;
          this.pending = { ...raw, ...this.pending }; this.onStatus('error'); this.timer = setTimeout(() => void this.flush(), 4000);
          if (e instanceof ApiError && e.status === 401) showSessionToast();
        }
      }
    })();
    await this.inflight; this.inflight = null;
    // after a failure the 4 s timer retries; flushing again here would loop with no pause while offline
    if (this.pending && !failed) await this.flush(keepalive);
  }
  dispose() { void this.flush(); savers.delete(this); }
}
export const flushAll = () => Promise.all([...savers].map((x) => x.flush()));
// Big pages cannot be sent with keepalive: ask the browser to confirm leaving so the save can finish.
if (typeof window !== 'undefined') window.addEventListener('beforeunload', (e) => { takeKeepaliveDropped(); savers.forEach((s) => void s.flush(true)); if (takeKeepaliveDropped() || [...savers].some((s) => s.hasPending)) e.preventDefault(); });

export function useStatusState() { return useState<SaveStatus>('idle'); }
export function useCloseOnEscape(on: boolean, close: () => void) {
  useEffect(() => { if (!on) return; const h = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [on, close]);
}
export { norm, stemWord } from './norm';
export const uid = () => Math.random().toString(36).slice(2, 10);

const MONTHS = lang() === 'es' ? ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] : ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "20 dic 2026, 14:32" in the browser's time zone */
export function fmtDateTime(iso: string): string {
  const d = new Date(iso); const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const localPart = (email: string) => email.split('@')[0] || email;
