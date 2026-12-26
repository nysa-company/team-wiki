import type { WikiBackend, HistoryEntry, PageRef } from './tools.ts';

/** In-memory WikiBackend: used by tests and by the phase-1 shell until the AFFiNE writer plugs in. */
export function createFakeBackend(opts: { delayMs?: number } = {}): WikiBackend & { pages: Map<string, { title: string; markdown: string; folder: string }>; calls: string[] } {
  const pages = new Map<string, { title: string; markdown: string; folder: string }>([
    ['doc-1', { title: 'Política de ejemplo', markdown: 'Texto de ejemplo de la política.', folder: 'Políticas' }],
  ]);
  const log: HistoryEntry[] = [];
  const undo = new Map<string, { docId: string; markdown: string }>();
  const calls: string[] = [];
  let n = 1;
  const sleep = () => (opts.delayMs ? new Promise((r) => setTimeout(r, opts.delayMs)) : undefined);
  const ref = (id: string): PageRef => ({ docId: id, title: pages.get(id)!.title, path: pages.get(id)!.folder });

  return {
    pages, calls,
    async search({ query }) {
      return [...pages.keys()].filter((id) => (pages.get(id)!.title + pages.get(id)!.markdown).toLowerCase().includes(query.toLowerCase())).map(ref);
    },
    async readPage({ docId }) {
      const p = pages.get(docId);
      if (!p) throw new Error('página no encontrada');
      return { docId, title: p.title, markdown: p.markdown, properties: { Estado: 'Vigente' } };
    },
    async listFolder({ path }) {
      return { path: path ?? '', folders: path ? [] : [...new Set([...pages.values()].map((p) => p.folder))], pages: [...pages.keys()].filter((id) => !path || pages.get(id)!.folder === path).map(ref) };
    },
    async createPage({ folder, title, markdown, actor }) {
      calls.push('createPage');
      await sleep();
      const docId = `doc-${++n}`;
      pages.set(docId, { title, markdown, folder });
      const changeId = `chg-${log.length + 1}`;
      undo.set(changeId, { docId, markdown: '' });
      log.push({ changeId, time: Date.now(), email: actor.email, tool: 'crear_pagina', docId, title, summary: 'página creada' });
      return { kind: 'done', docId, title, summary: 'página creada', afterRef: `snap-${changeId}` };
    },
    async editPage({ docId, markdown, mode, confirm, maxRemovalRatio, actor }) {
      calls.push(`editPage:start`);
      const p = pages.get(docId);
      if (!p) throw new Error('página no encontrada');
      await sleep();
      const next = mode === 'append' ? p.markdown + '\n' + markdown : markdown;
      const removedRatio = p.markdown.length ? Math.max(0, (p.markdown.length - next.length) / p.markdown.length) : 0;
      if (removedRatio > maxRemovalRatio && !confirm) return { kind: 'needs_confirmation', removedRatio };
      const changeId = `chg-${log.length + 1}`;
      undo.set(changeId, { docId, markdown: p.markdown });
      p.markdown = next;
      log.push({ changeId, time: Date.now(), email: actor.email, tool: 'editar_pagina', docId, title: p.title, summary: 'página editada' });
      calls.push('editPage:end');
      return { kind: 'done', docId, title: p.title, summary: 'página editada', beforeRef: `snap-before-${changeId}`, afterRef: `snap-${changeId}` };
    },
    async uploadFile(q) { calls.push(`uploadFile:${q.name}`); return { kind: 'done', docId: q.docId, title: pages.get(q.docId)?.title ?? '', summary: 'archivo subido (file:f1)', beforeRef: 'app:1' }; },
    async movePage(q) { calls.push(`movePage:${q.folder}`); return { kind: 'done', docId: q.docId, title: pages.get(q.docId)?.title ?? '', summary: 'página movida', beforeRef: 'page:{"k":"move","parentId":null,"afterId":null}' }; },
    async editProperties(q) { calls.push(`editProperties:${q.estado ?? ''}`); return { kind: 'done', docId: q.docId, title: pages.get(q.docId)?.title ?? '', summary: 'propiedades actualizadas', beforeRef: 'page:{"k":"props","title":"","icon":"","props":{}}' }; },
    async trashPage(q) { calls.push('trashPage'); return { kind: 'done', docId: q.docId, title: pages.get(q.docId)?.title ?? '', summary: 'a la papelera', beforeRef: 'page:{"k":"trash"}' }; },
    async restorePage(q) { calls.push('restorePage'); return { kind: 'done', docId: q.docId, title: pages.get(q.docId)?.title ?? '', summary: 'restaurada', beforeRef: 'page:{"k":"restore"}' }; },
    async sendFeedback(q) { calls.push(`sendFeedback:${q.docId ?? q.tool ?? ''}:${q.text}`); },
    async listFeedback() {
      return [
        { id: 1, kind: 'page', page: { id: 'doc-1', title: 'Bienvenida' }, tool: null, text: 'Está vieja', by: 'eva@example.com', times: 1, at: '2026-01-01T00:00:00.000Z', resolved: null },
        { id: 2, kind: 'connector', page: null, tool: 'buscar', text: 'Ya resuelto', by: 'eva@example.com', times: 1, at: '2026-01-01T00:00:00.000Z', resolved: {} },
        { id: 3, kind: 'search', page: null, tool: null, text: 'vacaciones', by: null, times: 4, at: '2026-01-01T00:00:00.000Z', resolved: null },
      ];
    },
    async history({ docId, limit }) {
      return log.filter((e) => !docId || e.docId === docId).slice(-limit).reverse();
    },
    async docOfChange(changeId) {
      const u = undo.get(changeId);
      if (!u) throw new Error('cambio no encontrado');
      return u.docId;
    },
    async revert({ changeId }) {
      const u = undo.get(changeId);
      if (!u) throw new Error('cambio no encontrado');
      pages.get(u.docId)!.markdown = u.markdown;
      return { kind: 'done', docId: u.docId, title: pages.get(u.docId)!.title, summary: 'cambio revertido' };
    },
  };
}
