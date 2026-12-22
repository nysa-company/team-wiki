// Dev-only in-memory API (enabled by ?mock=1 in `vite dev`). Not part of the production bundle.
import type { Block, Column, Database, Page, Row, TreeItem } from '../../shared/contract.ts';

type P = Page & { trashed?: boolean };
const id = () => Math.random().toString(36).slice(2, 10);
const para = (t: string): Block => ({ id: id(), type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] } as Block);
const pages = new Map<string, P>();
const dbs = new Map<string, Database>();
const rows = new Map<string, Row>();
const mk = (pid: string, parentId: string | null, title: string, icon: string, content: Block[] = [para('Texto de ejemplo en ' + title)]) =>
  pages.set(pid, { id: pid, parentId, title, icon, props: { Estado: 'Vigente', Dueño: 'Ana', Revisado: '2026-12-01' }, content, children: [], crumbs: [], readOnly: false, level: 'full', version: 1, updatedAt: new Date().toISOString(), updatedBy: 'mock' });
mk('home', null, 'Portada de la wiki', '🏠', [para('Bienvenido a la wiki.'), { id: id(), type: 'callout', props: { emoji: '💡', color: 'default' }, content: [{ type: 'text', text: 'Un recuadro', styles: {} }], children: [] } as Block, { id: id(), type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Políticas', styles: {} }], children: [] } as Block, para('Lista de políticas más abajo.')]);
mk('pol', 'home', 'Políticas de viaje', '📜'); mk('onb', 'home', 'Onboarding', '🚀'); mk('arch', null, 'Archivo', '🗄️');
const tree = (parent: string | null): TreeItem[] => [...pages.values()].filter((p) => p.parentId === parent && !p.trashed).map((p) => ({ id: p.id, title: p.title, icon: p.icon, children: tree(p.id), editable: true as const }));
const full = (p: P): Page => {
  const crumbs: Page['crumbs'] = []; let c = p.parentId ? pages.get(p.parentId) : undefined;
  while (c) { crumbs.unshift({ id: c.id, title: c.title, icon: c.icon }); c = c.parentId ? pages.get(c.parentId) : undefined; }
  return { ...p, crumbs, children: [...pages.values()].filter((x) => x.parentId === p.id && !x.trashed).map((x) => ({ id: x.id, title: x.title, icon: x.icon })) };
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
import { norm } from './norm';

const real = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
  if (!url.pathname.startsWith('/api/')) return real(input, init);
  const m = (init?.method ?? 'GET').toUpperCase(); const p = url.pathname.slice(5).split('/'); const b = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
  await new Promise((r) => setTimeout(r, 30));
  if (p[0] === 'me') return json({ email: 'mock@example.com', canEdit: true, homePageId: 'home', orgName: 'Acme', domain: 'example.com', settings: { homePageId: 'home', archivePageId: null, labels: {} } });
  if (p[0] === 'tree') return json(tree(null));
  if (p[0] === 'search') { const q = norm(url.searchParams.get('q') ?? ''); return json([...pages.values()].filter((x) => !x.trashed && norm(x.title).includes(q)).map((x) => ({ id: x.id, title: x.title, icon: x.icon, path: 'Wiki', snippet: '' }))); }
  if (p[0] === 'pages') {
    if (m === 'POST' && !p[1]) { const n = id(); mk(n, b.parentId, b.title ?? '', b.icon ?? '', []); return json(full(pages.get(n)!)); }
    const pg = pages.get(p[1]); if (!pg || pg.trashed) return json({ error: 'not_found', message: 'No existe' }, 404);
    if (m === 'GET') return json(full(pg));
    if (m === 'DELETE') { pg.trashed = true; return json({ ok: true }); }
    if (m === 'PATCH') { if (b.version !== pg.version) return json({ error: 'conflict', message: 'x', current: full(pg) }, 409); Object.assign(pg, Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'version'))); pg.version++; return json(full(pg)); }
  }
  if (p[0] === 'databases') {
    if (m === 'POST' && !p[1]) { const d: Database = { id: id(), pageId: b.pageId, title: '', columns: [{ id: 't', name: 'Nombre', type: 'title' }], views: [{ id: id(), name: 'Tabla', type: 'table' }], rows: [], templates: [], defaultTemplate: null, readOnly: false, version: 1 }; dbs.set(d.id, d); return json(d); }
    const d = dbs.get(p[1]); if (!d) return json({ error: 'not_found', message: 'x' }, 404);
    const out = () => ({ ...d, rows: d.rows.map((r) => rows.get(r.id)!) });
    if (p[2] === 'rows') { const r: Row = { id: id(), databaseId: d.id, cells: b.cells ?? {}, icon: '', content: [], version: 1, updatedAt: '', updatedBy: 'mock' }; rows.set(r.id, r); const i = b.afterId ? d.rows.findIndex((x) => x.id === b.afterId) : -1; d.rows.splice(i >= 0 ? i + 1 : d.rows.length, 0, r); return json(r); }
    if (m === 'GET') return json(out());
    if (m === 'PATCH') { if (b.version !== d.version) return json({ error: 'conflict', message: 'x' }, 409); for (const k of ['title', 'columns', 'views'] as const) if (b[k] !== undefined) (d as unknown as Record<string, unknown>)[k] = b[k]; d.version++; return json(out()); }
  }
  if (p[0] === 'rows') {
    const r = rows.get(p[1]); if (!r) return json({ error: 'not_found', message: 'x' }, 404);
    if (p[2] === 'move') { const d = dbs.get(r.databaseId)!; d.rows = d.rows.filter((x) => x.id !== r.id); const i = b.afterId ? d.rows.findIndex((x) => x.id === b.afterId) : -1; d.rows.splice(i + 1, 0, r); return json({ ok: true }); }
    if (m === 'DELETE') { const d = dbs.get(r.databaseId)!; d.rows = d.rows.filter((x) => x.id !== r.id); return json({ ok: true }); }
    if (m === 'PATCH') { if (b.version !== r.version) return json({ error: 'conflict', message: 'x' }, 409); if (b.cells) r.cells = { ...r.cells, ...b.cells }; if (b.icon !== undefined) r.icon = b.icon; if (b.content) r.content = b.content; r.version++; return json(r); }
  }
  return json({ error: 'not_found', message: 'x' }, 404);
};
export type { Column };
