// WikiBackend on wiki-app's HTTP API. Every request carries the service token and the signed-in person's email
// (X-Acting-User): the app applies that person's access on each page, so this file has no access rules of its own.
import type { Store } from '../db/store.ts';
import type { Actor, FeedbackItem, HistoryEntry, NeedsConfirmation, PageRef, WikiBackend, WriteDone } from '../server/tools.ts';
import { DatabaseOps, SNAP, decodeSnap } from './databases.ts';
import { blockId, blocksToMarkdown, houseFormat, mergePlan, parseAppend, parseBlocks, planReplace, type Block, type RenderCtx } from './markdown.ts';
import { viewBase, withDisplay, type BaseView, type Db } from './db-render.ts';
import { importExternalFiles, isImageType, MAX_FILE_BYTES, nameFromUrl, safeDownload, sniffType, type ImportDeps } from './files.ts';
import { tr } from '../i18n.ts';

export interface WikiAppOpts { url: string; token: string; store: Store; fetch?: typeof fetch; timeoutMs?: number; /** test hook: DNS/socket doubles for url downloads */ download?: import('./files.ts').DownloadDeps }

const NOT_FOUND = tr('No existe o no tengo acceso a esa página.');
const CONFLICT = tr('Otra persona editó esta página al mismo tiempo y su cambio choca con el tuyo. Vuelve a leerla con leer_pagina y repite tu edición.');

export class WikiAppError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

interface Page {
  id: string; title: string; icon: string; props: Record<string, string>; content: Block[]; version: number; readOnly: boolean;
  children: { id: string; title: string; icon: string }[]; crumbs: { id: string; title: string }[];
}
interface TreeItem { id: string; title: string; children: TreeItem[] }

const enc = encodeURIComponent;
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => [b, ...flat(b.children ?? [])]);
const ref = (v: number) => `app:${v}`;
const PROPS = ['Estado', 'Dueño', 'Revisado'];
const STATES = ['Vigente', 'Borrador', 'Por revisar', 'Desactualizada'];
/** Built-in names in this service's language. Stored values are always the Spanish ones above. */
const BUILT_IN: Record<string, string> = {
  Estado: tr('Estado'), Dueño: tr('Dueño'), Revisado: tr('Revisado'),
  Vigente: tr('Vigente'), Borrador: tr('Borrador'), 'Por revisar': tr('Por revisar'), Desactualizada: tr('Desactualizada'),
};
const warnText = (w: string[]) => (w.length ? tr(' (avisos: {0})', w.join('; ')) : '');
/** Before-state of page operations lives in the audit beforeRef as `page:<json>` (the other kinds are `app:<version>` and `db:…`). */
type PageOp =
  | { k: 'move'; parentId: string | null; afterId: string | null }
  | { k: 'props'; title: string; icon: string; props: Record<string, string> }
  | { k: 'trash' } // undo = restore from trash
  | { k: 'restore' }; // undo = send back to trash
const pageRef = (o: PageOp) => `page:${JSON.stringify(o)}`;
const parsePageRef = (r: string): PageOp => JSON.parse(r.slice(5)) as PageOp;

/** Insert `block` after the block `afterId` (any depth), or at the end of the top level when `afterId` is undefined/'final'. */
export function insertBlock(content: Block[], block: Block, afterId?: string): Block[] | null {
  const out = structuredClone(content);
  if (!afterId || afterId === 'final') return [...out, block];
  const go = (list: Block[]): boolean => {
    const i = list.findIndex((b) => b.id === afterId);
    if (i >= 0) { list.splice(i + 1, 0, block); return true; }
    return list.some((b) => go(b.children ?? []));
  };
  return go(out) ? out : null;
}

export class WikiAppBackend implements WikiBackend {
  private o: WikiAppOpts;
  db: DatabaseOps;
  constructor(o: WikiAppOpts) { this.o = o; this.db = new DatabaseOps((a, m, p, b) => this.req(a, m, p, b)); }
  ready(): boolean { return true; }

  private async req<T>(actor: Actor | undefined, method: string, path: string, body?: unknown, raw?: { body: Buffer; type: string }): Promise<T> {
    if (!actor) throw new Error(tr('No autenticado.'));
    const write = method !== 'GET';
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.o.url + path, {
        method,
        headers: {
          authorization: `Bearer ${this.o.token}`, 'x-acting-user': actor.email, accept: 'application/json',
          ...(raw ? { 'content-type': raw.type } : body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: raw ? new Uint8Array(raw.body) : body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
      });
    } catch {
      throw new Error(tr('No se pudo contactar la wiki.'));
    }
    if (res.ok) return (await res.json()) as T;
    const apiMsg = String(((await res.json().catch(() => ({}))) as { message?: string }).message ?? '');
    const s = res.status;
    throw new WikiAppError(s,
      s === 404 ? NOT_FOUND
        : s === 403 ? (write ? tr('No tienes permiso de edición sobre esa página{0}.', apiMsg ? ` (${apiMsg})` : '') : NOT_FOUND)
        : s === 401 ? tr('La wiki rechazó la credencial del servicio.')
        : s === 409 ? CONFLICT
        : s < 500 ? apiMsg || tr('La wiki rechazó la solicitud (HTTP {0}).', s)
        : tr('La wiki no respondió bien (HTTP {0}).', s));
  }

  private getPage(actor: Actor | undefined, id: string) { return this.req<Page>(actor, 'GET', `/api/pages/${enc(id)}`); }

  /** Names people see for the built-in properties and states: the workspace's own, else the translated ones. */
  private async names(actor: Actor | undefined): Promise<(k: string) => string> {
    const own = await this.req<{ settings?: { labels?: Record<string, string> } }>(actor, 'GET', '/api/me').then((m) => m.settings?.labels ?? {}, () => ({} as Record<string, string>));
    return (k) => own[k] ?? BUILT_IN[k] ?? k;
  }

  /** The stored state for what was typed: a shown name or the built-in one. */
  private async state(actor: Actor, typed: string): Promise<string | undefined> {
    const name = await this.names(actor), same = (a: string) => a.toLowerCase() === typed.trim().toLowerCase();
    return STATES.find((s) => same(name(s))) ?? STATES.find((s) => same(s) || same(BUILT_IN[s]));
  }

  /** id -> title for the page mentions in `content` (one tree read, only when there are mentions). */
  private async titles(actor: Actor | undefined, content: Block[]): Promise<((id: string) => string | undefined) | undefined> {
    if (!JSON.stringify(content).includes('"pageMention"')) return undefined;
    const map = new Map<string, string>();
    const walk = (t: TreeItem[]) => t.forEach((x) => (map.set(x.id, x.title), walk(x.children ?? [])));
    walk(await this.req<TreeItem[]>(actor, 'GET', '/api/tree'));
    return (id) => map.get(id);
  }

  /** `path` = a page id, or page titles from the root ("01 Empresa/Personas"). No path = the root. Ambiguity is an error, never a guess. */
  private async resolve(actor: Actor | undefined, path: string | undefined): Promise<{ node: TreeItem | null; roots: TreeItem[]; path: string }> {
    const roots = await this.req<TreeItem[]>(actor, 'GET', '/api/tree');
    const names = (path ?? '').split('/').map((x) => x.trim()).filter(Boolean);
    if (!names.length) return { node: null, roots, path: '' };
    const find = (t: TreeItem[], trail: string[]): { node: TreeItem; trail: string[] } | null => {
      for (const x of t) {
        if (x.id === path!.trim()) return { node: x, trail: [...trail, x.title] };
        const r = find(x.children ?? [], [...trail, x.title]);
        if (r) return r;
      }
      return null;
    };
    const byId = names.length === 1 ? find(roots, []) : null;
    if (byId) return { node: byId.node, roots, path: byId.trail.join('/') };
    let level = roots, node: TreeItem | null = null;
    for (const name of names) {
      const hit = level.filter((x) => x.title === name);
      if (hit.length !== 1) throw new Error(hit.length ? tr('La carpeta "{0}" es ambigua (hay varias con ese nombre).', name) : tr('No existe la carpeta "{0}" (o no tengo acceso).', path!));
      node = hit[0];
      level = node.children ?? [];
    }
    return { node, roots, path: names.join('/') };
  }

  /** Where a page is created or moved to. Only an explicit "/" is the top level: a blank folder is an error, never a guess. */
  private async destination(actor: Actor, folder: string): Promise<{ id: string | null; path: string }> {
    if (folder.trim() === '/') return { id: null, path: '/' };
    const r = await this.resolve(actor, folder);
    if (!r.node) throw new Error(tr('Indica una carpeta ("/" = nivel principal).'));
    return { id: r.node.id, path: r.path };
  }

  /** Databases of the page's top-level blocks, as the acting person sees them (null = no access / gone). */
  private async dbCtx(actor: Actor | undefined, content: Block[]): Promise<RenderCtx> {
    const ids = [...new Set(content.filter((b) => b.type === 'database').map((b) => String(b.props?.databaseId ?? '')).filter(Boolean))].slice(0, 20);
    const dbs = new Map<string, Db | null>();
    await Promise.all(ids.map(async (id) => { dbs.set(id, await this.req<Db>(actor, 'GET', `/api/databases/${enc(id)}?display=1`).then(withDisplay).catch(() => null)); }));
    return { dbs };
  }

  async readDatabase({ id, filter, limit, from, actor }: { id: string; filter?: string; limit?: number; from?: number; actor?: Actor }): Promise<BaseView> {
    return viewBase(withDisplay(await this.req<Db>(actor, 'GET', `/api/databases/${enc(id)}?display=1`)), { filtro: filter, limite: limit, desde: from });
  }

  async search({ query, limit, actor }: { query: string; limit: number; actor?: Actor }): Promise<PageRef[]> {
    const hits = await this.req<{ id: string; title: string; path: string; rowId?: string }[]>(actor, 'GET', `/api/search?q=${enc(query)}`);
    const top = hits.slice(0, limit);
    // a row hit: `path` ends with the page that holds the database; find the database (and its title) that has the row
    const bases = new Map<string, Promise<{ id: string; title: string; rows: Set<string> }[]>>();
    const basesOf = (pageId: string) => {
      if (!bases.has(pageId)) bases.set(pageId, (async () => {
        const page = await this.getPage(actor, pageId);
        const ctx = await this.dbCtx(actor, flat(page.content ?? []));
        return [...ctx.dbs!.values()].filter((d): d is Db => !!d).map((d) => ({ id: d.id, title: d.title, rows: new Set(d.rows.map((r) => r.id)) }));
      })().catch(() => []));
      return bases.get(pageId)!;
    };
    const rowPages = [...new Set(top.filter((h) => h.rowId).map((h) => h.id))].slice(0, 5);
    rowPages.forEach(basesOf);
    return Promise.all(top.map(async (h) => {
      const ref: PageRef = { docId: h.id, title: h.title, path: h.path || undefined };
      if (!h.rowId) return ref;
      const segs = (h.path || '').split(' / ');
      const base = rowPages.includes(h.id) ? (await basesOf(h.id)).find((b) => b.rows.has(h.rowId!)) : undefined;
      return { ...ref, row: { rowId: h.rowId, page: segs[segs.length - 1] || h.title, ...(base ? { base: base.title, baseId: base.id } : {}) } };
    }));
  }

  async readPage({ docId, actor }: { docId: string; actor?: Actor }) {
    const p = await this.getPage(actor, docId);
    const properties: Record<string, string> = {};
    const keys = [...PROPS, ...Object.keys(p.props ?? {}).filter((k) => !PROPS.includes(k)).sort()];
    const name = Object.keys(p.props ?? {}).length ? await this.names(actor) : (k: string) => k;
    for (const k of keys) if (p.props?.[k]) properties[name(k)] = k === 'Estado' ? name(p.props[k]) : p.props[k];
    if (p.crumbs?.length) properties[tr('Carpeta')] = p.crumbs.map((c) => c.title).join('/');
    const markdown = blocksToMarkdown(p.content ?? [], await this.titles(actor, p.content ?? []), await this.dbCtx(actor, p.content ?? []));
    const ids = [...new Set(flat(p.content ?? []).filter((b) => b.type === 'synced').map((b) => String(b.props?.syncId ?? '')).filter(Boolean))].slice(0, 20);
    const synced = (await Promise.all(ids.map(async (id) => {
      const c = await this.req<{ content: Block[] }>(actor, 'GET', `/api/synced/${enc(id)}`).then((s) => s.content ?? [], () => null); // null = no access or gone
      return c && { blockId: blockId(flat(p.content).find((b) => b.type === 'synced' && b.props?.syncId === id)!, 0), markdown: blocksToMarkdown(c, await this.titles(actor, c)) };
    }))).filter((x) => x !== null);
    return {
      docId, title: p.title, markdown, properties, synced,
      children: (p.children ?? []).map((c) => ({ docId: c.id, title: c.title, path: [...(p.crumbs ?? []).map((x) => x.title), p.title].join('/') })),
    };
  }

  async listFolder({ path, actor }: { path?: string; actor?: Actor }) {
    const r = await this.resolve(actor, path);
    const kids = r.node ? r.node.children ?? [] : r.roots;
    return {
      path: r.path,
      folders: kids.filter((k) => (k.children ?? []).length).map((k) => k.title), // a "folder" is a page with sub-pages
      pages: kids.map((k) => ({ docId: k.id, title: k.title, path: r.path })), // every child is a page, with an id you can read
    };
  }

  async createPage(q: { folder: string; title: string; markdown: string; estado?: string; dueno?: string; icono?: string; actor: Actor }): Promise<WriteDone> {
    const to = await this.destination(q.actor, q.folder);
    const content = houseFormat(parseAppend(q.markdown));
    const props: Record<string, string> = {};
    if (q.estado) props['Estado'] = (await this.state(q.actor, q.estado)) ?? q.estado;
    if (q.dueno) props['Dueño'] = q.dueno;
    let page: Page;
    try {
      page = await this.req<Page>(q.actor, 'POST', '/api/pages', { parentId: to.id, title: q.title, ...(q.icono ? { icon: q.icono } : {}) });
    } catch (e) {
      if (e instanceof WikiAppError && e.status === 403) throw new Error(tr('La carpeta "{0}" es de solo lectura o no tienes permiso para crear páginas ahí.', q.folder));
      throw e;
    }
    const warns: string[] = [];
    if (content.length) await importExternalFiles(content, q.actor, this.importDeps(q.actor, page.id, warns));
    if (content.length || Object.keys(props).length) {
      try {
        page = await this.req<Page>(q.actor, 'PATCH', `/api/pages/${enc(page.id)}`, { version: page.version, ...(content.length ? { content } : {}), ...(Object.keys(props).length ? { props } : {}) });
      } catch (e) {
        throw new Error(tr('La página se creó (id {0}) pero no se pudo escribir su contenido: {1}', page.id, (e as Error).message));
      }
    }
    return { kind: 'done', docId: page.id, title: page.title, summary: tr('página creada en {0}{1}', to.path, warnText(warns)), afterRef: ref(page.version) };
  }

  async editPage(q: { docId: string; markdown: string; mode: 'replace' | 'append'; confirm: boolean; maxRemovalRatio: number; actor: Actor }): Promise<WriteDone | NeedsConfirmation> {
    const page = await this.getPage(q.actor, q.docId);
    if (page.readOnly) throw new Error(tr('Esa página es de solo lectura (o no tienes permiso de edición).'));
    const base = page.content ?? [];
    const titleOf = await this.titles(q.actor, base);
    const added = q.mode === 'append' ? parseAppend(q.markdown) : [];
    // database sections are only compared with the current table to warn about ignored edits: fetch only when the text has one
    const ctx = q.mode === 'replace' && q.markdown.includes('Base de datos «') ? await this.dbCtx(q.actor, base) : undefined;
    const plan = q.mode === 'replace' ? planReplace(base, q.markdown, titleOf, ctx) : null;
    const note = plan?.notes.length ? tr(' Nota: {0}', plan.notes.join(' ')) : '';
    if (plan && plan.removedRatio > q.maxRemovalRatio && !q.confirm) return { kind: 'needs_confirmation', removedRatio: plan.removedRatio };
    if (plan ? plan.noop : !added.length) return { kind: 'done', docId: q.docId, title: page.title, summary: tr('sin cambios (el contenido ya era igual).{0}', note), noop: true };
    const warns: string[] = [];
    const keep = new Set<string>();
    const collect = (bs: Block[]) => bs.forEach((b) => { const u = (b.props as { url?: unknown } | undefined)?.url; if (typeof u === 'string') keep.add(u); collect(b.children ?? []); });
    collect(base);
    await importExternalFiles(plan ? plan.content : added, q.actor, { ...this.importDeps(q.actor, q.docId, warns), keep });
    const patch = (version: number, content: Block[]) => this.req<Page>(q.actor, 'PATCH', `/api/pages/${enc(q.docId)}`, { version, content });
    let from = page.version, done: Page;
    try {
      done = await patch(from, plan ? plan.content : [...base, ...added]); // external files were imported in place above
    } catch (e) {
      if (!(e instanceof WikiAppError) || e.status !== 409) throw e;
      // someone saved first: re-read and re-apply only what still applies cleanly
      const cur = await this.getPage(q.actor, q.docId);
      const merged = plan ? mergePlan(base, plan, cur.content ?? [], titleOf) : [...(cur.content ?? []), ...added];
      if (!merged) throw new Error(CONFLICT);
      from = cur.version;
      try { done = await patch(from, merged); } catch (e2) {
        if (e2 instanceof WikiAppError && e2.status === 409) throw new Error(CONFLICT);
        throw e2;
      }
    }
    return { kind: 'done', docId: q.docId, title: done.title, summary: (q.mode === 'append' ? tr('contenido agregado al final') : tr('contenido reemplazado')) + note + warnText(warns), beforeRef: ref(from), afterRef: ref(done.version) };
  }

  // ---- files and page operations

  private importDeps(actor: Actor, pageId: string, warns: string[]): ImportDeps {
    return { upload: (bytes, type, name) => this.upload(actor, bytes, type, name, pageId), download: (u) => safeDownload(u, this.o.download), warn: (m) => warns.push(m) };
  }

  private async upload(actor: Actor, bytes: Buffer, type: string, name: string, pageId: string): Promise<string> {
    return (await this.req<{ url: string }>(actor, 'POST', `/api/files?name=${enc(name)}&pageId=${enc(pageId)}`, undefined, { body: bytes, type })).url;
  }

  /** Store a file (from a public https url or base64) and insert an image/file block into the page. */
  async uploadFile(q: { docId: string; url?: string; base64?: string; name: string; afterBlockId?: string; caption?: string; actor: Actor }): Promise<WriteDone> {
    if (!!q.url === !!q.base64) throw new Error(tr('Indica exactamente uno: url o base64.'));
    const name = q.name.replace(/[\x00-\x1f/\\]/g, '').trim().slice(0, 200) || (q.url ? nameFromUrl(q.url) : 'archivo');
    const page = await this.getPage(q.actor, q.docId);
    if (page.readOnly) throw new Error(tr('Esa página es de solo lectura (o no tienes permiso de edición).'));
    let bytes: Buffer;
    if (q.url) bytes = (await safeDownload(q.url, this.o.download)).bytes;
    else {
      const b64 = q.base64!.replace(/\s/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error(tr('El base64 no es válido.'));
      if (Math.floor((b64.length * 3) / 4) > MAX_FILE_BYTES + 2) throw new Error(tr('El archivo pasa de 25 MB.'));
      bytes = Buffer.from(b64, 'base64');
      if (bytes.length > MAX_FILE_BYTES) throw new Error(tr('El archivo pasa de 25 MB.'));
    }
    if (!bytes.length) throw new Error(tr('El archivo está vacío.'));
    const type = sniffType(bytes); // from the bytes, never from the name
    const fileUrl = await this.upload(q.actor, bytes, type, name, q.docId);
    const caption = q.caption ?? '';
    const block = (isImageType(type)
      ? { type: 'image', props: { url: fileUrl, caption, name }, children: [] }
      : { type: 'file', props: { url: fileUrl, name, caption }, children: [] }) as unknown as Block;
    let cur = page;
    for (let attempt = 0; ; attempt++) {
      const content = insertBlock(cur.content ?? [], block, q.afterBlockId);
      if (!content) throw new Error(tr('No encontré el bloque {0} en la página (el archivo ya quedó guardado: {1}). Vuelve a leerla con leer_pagina.', q.afterBlockId ?? '', fileUrl));
      try {
        const done = await this.req<Page>(q.actor, 'PATCH', `/api/pages/${enc(q.docId)}`, { version: cur.version, content });
        return { kind: 'done', docId: q.docId, title: done.title, summary: `${isImageType(type) ? tr('imagen subida') : tr('archivo subido')} (${fileUrl})`, beforeRef: ref(cur.version), afterRef: ref(done.version) };
      } catch (e) {
        if (!(e instanceof WikiAppError) || e.status !== 409 || attempt) throw e;
        cur = await this.getPage(q.actor, q.docId); // someone saved first: insert again into the fresh content
      }
    }
  }

  /** Where a page sits now: parent id and the sibling before it (null = first). */
  private async placeOf(actor: Actor, docId: string): Promise<{ parentId: string | null; afterId: string | null }> {
    const p = await this.getPage(actor, docId);
    const parentId = p.crumbs?.length ? p.crumbs[p.crumbs.length - 1].id : null;
    const sibs = parentId ? (await this.getPage(actor, parentId)).children : await this.req<TreeItem[]>(actor, 'GET', '/api/tree');
    const i = sibs.findIndex((x) => x.id === docId);
    return { parentId, afterId: i > 0 ? sibs[i - 1].id : null };
  }

  async movePage(q: { docId: string; folder: string; afterId?: string; actor: Actor }): Promise<WriteDone> {
    const to = await this.destination(q.actor, q.folder);
    const before = await this.placeOf(q.actor, q.docId);
    const page = await this.getPage(q.actor, q.docId);
    await this.req(q.actor, 'POST', `/api/pages/${enc(q.docId)}/move`, { parentId: to.id, afterId: q.afterId ?? undefined });
    return { kind: 'done', docId: q.docId, title: page.title, summary: tr('página movida a {0}', to.path), beforeRef: pageRef({ k: 'move', ...before }) };
  }

  async editProperties(q: { docId: string; title?: string; icon?: string; estado?: string; dueno?: string; revisado?: string; actor: Actor }): Promise<WriteDone> {
    const page = await this.getPage(q.actor, q.docId);
    if (page.readOnly) throw new Error(tr('Esa página es de solo lectura (o no tienes permiso de edición).'));
    const props = { ...(page.props ?? {}) };
    if (q.estado !== undefined) {
      const s = await this.state(q.actor, q.estado);
      if (!s) { const name = await this.names(q.actor); throw new Error(tr('Estado desconocido: "{0}". Estados: {1}.', q.estado, STATES.map(name).join(', '))); }
      props['Estado'] = s;
    }
    if (q.dueno !== undefined) props['Dueño'] = q.dueno;
    if (q.revisado !== undefined) props['Revisado'] = q.revisado;
    const title = q.title ?? page.title, icon = q.icon ?? page.icon;
    if (title === page.title && icon === page.icon && JSON.stringify(props) === JSON.stringify(page.props ?? {})) return { kind: 'done', docId: q.docId, title: page.title, summary: tr('sin cambios (ya era igual)'), noop: true };
    const before: PageOp = { k: 'props', title: page.title, icon: page.icon, props: page.props ?? {} };
    const done = await this.req<Page>(q.actor, 'PATCH', `/api/pages/${enc(q.docId)}`, { version: page.version, title, icon, props });
    return { kind: 'done', docId: q.docId, title: done.title, summary: tr('propiedades actualizadas'), beforeRef: pageRef(before), afterRef: ref(done.version) };
  }

  async sendFeedback(q: { text: string; docId?: string; tool?: string; actor: Actor }): Promise<void> {
    await this.req(q.actor, 'POST', '/api/feedback', { kind: q.docId ? 'page' : 'connector', pageId: q.docId, tool: q.tool, text: q.text });
  }

  listFeedback(q: { actor: Actor }): Promise<FeedbackItem[]> { return this.req(q.actor, 'GET', '/api/feedback'); }

  async trashPage(q: { docId: string; actor: Actor }): Promise<WriteDone> {
    const page = await this.getPage(q.actor, q.docId);
    await this.req(q.actor, 'DELETE', `/api/pages/${enc(q.docId)}`);
    return { kind: 'done', docId: q.docId, title: page.title, summary: tr('página enviada a la papelera (se puede restaurar)'), beforeRef: pageRef({ k: 'trash' }) };
  }

  async restorePage(q: { docId: string; actor: Actor }): Promise<WriteDone> {
    await this.req(q.actor, 'POST', `/api/pages/${enc(q.docId)}/restore`, {});
    const page = await this.getPage(q.actor, q.docId).catch(() => null);
    return { kind: 'done', docId: q.docId, title: page?.title ?? '', summary: tr('página restaurada de la papelera'), beforeRef: pageRef({ k: 'restore' }) };
  }

  /** Undo a `page:` operation; returns the inverse ref so the undo can itself be undone. */
  private async undoPageOp(actor: Actor, docId: string, op: PageOp): Promise<{ title: string; beforeRef: string }> {
    if (op.k === 'trash') { const r = await this.restorePage({ docId, actor }); return { title: r.title, beforeRef: pageRef({ k: 'restore' }) }; }
    if (op.k === 'restore') { const r = await this.trashPage({ docId, actor }); return { title: r.title, beforeRef: pageRef({ k: 'trash' }) }; }
    if (op.k === 'move') {
      const now = await this.placeOf(actor, docId);
      await this.req(actor, 'POST', `/api/pages/${enc(docId)}/move`, { parentId: op.parentId, afterId: op.afterId });
      return { title: (await this.getPage(actor, docId)).title, beforeRef: pageRef({ k: 'move', ...now }) };
    }
    const cur = await this.getPage(actor, docId);
    const done = await this.req<Page>(actor, 'PATCH', `/api/pages/${enc(docId)}`, { version: cur.version, title: op.title, icon: op.icon, props: op.props });
    return { title: done.title, beforeRef: pageRef({ k: 'props', title: cur.title, icon: cur.icon, props: cur.props ?? {} }) };
  }

  async history({ docId, limit, actor }: { docId?: string; limit: number; actor?: Actor }): Promise<HistoryEntry[]> {
    const rows: HistoryEntry[] = this.o.store.listAudit({ docId, limit }).map((r) => ({ changeId: String(r.seq), time: r.time, email: r.email, tool: r.tool, docId: r.docId, title: r.title, summary: r.summary }));
    if (docId && actor) {
      const vs = await this.req<{ n: number; title: string; updatedAt: string; updatedBy: string }[]>(actor, 'GET', `/api/pages/${enc(docId)}/versions`).catch(() => []);
      for (const v of vs) rows.push({ changeId: `version:${docId}:${v.n}`, time: Date.parse(v.updatedAt) || 0, email: v.updatedBy, tool: tr('versión anterior'), docId, title: v.title, summary: tr('estado guardado de la versión {0} (restaurable)', v.n) });
    }
    return rows.sort((a, b) => b.time - a.time).slice(0, limit);
  }

  /** changeId = audit row number, or `version:<docId>:<n>` for a saved page version. */
  private target(changeId: string): { docId: string; n: number; op?: PageOp } {
    const v = /^version:(.+):(\d+)$/.exec(changeId);
    if (v) return { docId: v[1], n: Number(v[2]) };
    const row = this.o.store.getAudit(Number(changeId));
    if (!row || !row.docId) throw new Error(tr('Cambio no encontrado.'));
    if (!row.beforeRef) throw new Error(tr('Ese cambio creó la página; no se puede revertir (este servicio nunca borra páginas).'));
    if (row.beforeRef.startsWith('page:')) return { docId: row.docId, n: 0, op: parsePageRef(row.beforeRef) };
    if (!row.beforeRef.startsWith('app:') && !row.beforeRef.startsWith(SNAP)) throw new Error(tr('Ese cambio es de la wiki anterior (AFFiNE); no se puede revertir aquí.'));
    return { docId: row.docId, n: row.beforeRef.startsWith(SNAP) ? 0 : Number(row.beforeRef.slice(4)) };
  }

  async docOfChange(changeId: string): Promise<string> { return this.target(changeId).docId; }

  async revert({ changeId, actor }: { changeId: string; actor: Actor }): Promise<WriteDone> {
    const { docId, n, op } = this.target(changeId);
    if (op) { const u = await this.undoPageOp(actor, docId, op); return { kind: 'done', docId, title: u.title, summary: tr('cambio {0} revertido', changeId), beforeRef: u.beforeRef }; }
    const before = /^\d+$/.test(changeId) ? this.o.store.getAudit(Number(changeId))?.beforeRef : undefined;
    if (before?.startsWith(SNAP)) return this.db.revert({ snapshot: decodeSnap(before), actor, changeId });
    const cur = await this.getPage(actor, docId);
    const done = await this.req<Page>(actor, 'POST', `/api/pages/${enc(docId)}/restore-version`, { version: cur.version, n });
    return { kind: 'done', docId, title: done.title, summary: tr('cambio {0} revertido', changeId), beforeRef: ref(cur.version), afterRef: ref(done.version) };
  }
}
