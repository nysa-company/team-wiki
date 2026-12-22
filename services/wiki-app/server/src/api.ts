import express from 'express';
import { z } from 'zod';
import type { Config } from './config.ts';
import type { Auth } from './auth/session.ts';
import { sameSecret } from './auth/session.ts';
import { HttpError } from './errors.ts';
import type { DatabaseUpdate, PageUpdate, RowUpdate, Store, Viewer } from './store.ts';
import type { Access, Block, Group, Member, Role } from '../../shared/contract.ts';
import { LABEL_KEYS } from '../../shared/contract.ts';
import { atLeast, cleanAccess, levelIn } from './access.ts';
import { tr } from '../../shared/i18n.ts';

const Blocks = z.array(z.looseObject({ type: z.string() }));
const Cells = z.record(z.string(), z.union([z.string(), z.array(z.string()), z.number(), z.boolean(), z.null()]));
const Column = z.object({
  id: z.string().min(1), name: z.string().max(200),
  type: z.enum(['title', 'text', 'select', 'multiSelect', 'date', 'checkbox', 'number', 'url', 'person', 'email', 'phone', 'files', 'relation', 'formula']),
  options: z.array(z.object({ id: z.string(), value: z.string(), color: z.string() })).optional(),
  width: z.number().optional(),
  relationDb: z.string().max(100).optional(), formula: z.string().max(1000).optional(),
});
const Columns = z.array(Column).min(1).refine((c) => c[0].type === 'title' && c.filter((x) => x.type === 'title').length === 1, 'Debe haber una sola columna de título, la primera');
const View = z.object({
  id: z.string().min(1), name: z.string().max(200), type: z.enum(['table', 'board', 'gallery', 'list', 'calendar']),
  groupBy: z.string().optional(), dateBy: z.string().optional(), calc: z.record(z.string(), z.string().max(20)).optional(), hidden: z.array(z.string()).optional(),
  sort: z.array(z.object({ columnId: z.string(), dir: z.enum(['asc', 'desc']) })).optional(),
  filter: z.array(z.object({ columnId: z.string(), op: z.enum(['contains', 'is', 'isEmpty', 'isNotEmpty']), value: z.string().optional() })).optional(),
});
const Version = z.number().int().min(1);
const After = z.string().nullable().optional();

const S = {
  pageCreate: z.object({ parentId: z.string().nullable(), title: z.string().max(500).optional(), icon: z.string().max(32).optional(), afterId: After }),
  pagePatch: z.object({ version: Version, title: z.string().max(500).optional(), icon: z.string().max(32).optional(), props: z.record(z.string(), z.string()).optional(), content: Blocks.optional() }),
  pageMove: z.object({ parentId: z.string().nullable(), afterId: After }),
  dbCreate: z.object({ pageId: z.string().min(1) }),
  dbPatch: z.object({ version: Version, title: z.string().max(500).optional(), columns: Columns.optional(), views: z.array(View).min(1).optional(), defaultTemplate: z.string().max(100).nullable().optional() }),
  rowCreate: z.object({ cells: Cells.optional(), afterId: After, templateId: z.string().max(100).optional(), template: z.boolean().optional() }),
  rowsCreate: z.object({ rows: z.array(Cells).min(1).max(2000) }),
  rowsDelete: z.object({ ids: z.array(z.string()).max(2000) }),
  pageOptions: z.object({ template: z.boolean().optional(), fullWidth: z.boolean().optional() }),
  applyTemplate: z.object({ templateId: z.string().min(1).max(100) }),
  syncedCreate: z.object({ pageId: z.string().min(1), content: Blocks }),
  syncedPatch: z.object({ version: Version, content: Blocks }),
  feedback: z.object({ kind: z.enum(['page', 'connector']), pageId: z.string().min(1).max(100).optional(), tool: z.string().max(60).optional(), text: z.string().trim().min(1).max(2000) }).refine((f) => f.kind !== 'page' || !!f.pageId, { path: ['pageId'] }),
  feedbackPatch: z.object({ resolved: z.boolean() }),
  rowPatch: z.object({ version: Version, cells: Cells.optional(), icon: z.string().max(32).optional(), content: Blocks.optional() }),
  access: z.object({ access: z.unknown() }),
  groupCreate: z.object({ name: z.string().trim().min(1).max(80) }),
  groupPatch: z.object({ name: z.string().trim().min(1).max(80).optional(), members: z.array(z.string()).max(1000).optional() }),
  member: z.object({ role: z.enum(['editor', 'admin']) }),
  restoreVersion: z.object({ version: Version, n: Version }),
  settings: z.object({ homePageId: z.string().max(100).nullable().optional(), archivePageId: z.string().max(100).nullable().optional(), labels: z.partialRecord(z.enum([...LABEL_KEYS.props, ...LABEL_KEYS.states]), z.string().trim().max(60)).optional() }),
  rowMove: z.object({ afterId: z.string().nullable() }),
};

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const where = r.error.issues[0]?.path.join('.');
  throw new HttpError(400, 'bad_request', tr('Datos inválidos{0}', where ? ` (${where})` : ''));
}

// shown inline; anything else (Excel, Word, html…) is only offered as a download, never rendered
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf)$/;
const FILE_HEADERS = { 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };

export interface ApiDeps { config: Config; store: Store; auth: Auth }

export function createApiRouter(d: ApiDeps): express.Router {
  const { config: cfg, store, auth } = d;
  const r = express.Router();
  const viewer = (res: express.Response) => res.locals.viewer as Viewer;
  const asAdmin = (res: express.Response): Viewer => {
    if (!viewer(res).isAdmin) throw new HttpError(403, 'forbidden', tr('Solo administradores pueden hacer esto'));
    return viewer(res);
  };
  /** fixed admin > admin row > Editores group (EDITOR_EMAILS count as fixed members) > reader */
  const roleOf = async (e: string, groups: ReadonlySet<string>): Promise<Role> =>
    cfg.adminEmails.has(e) || (await store.memberRole(e)) === 'admin' ? 'admin' : groups.has('editores') ? 'editor' : 'reader';
  /** Validated access: levels, groups' shape, people only @ALLOWED_DOMAIN. */
  const accessOf = (raw: unknown): Access => {
    let a: Access;
    try { a = cleanAccess(raw); } catch (e) { throw new HttpError(400, 'bad_request', (e as Error).message); }
    for (const g of a.grants) if (g.type === 'user') cleanEmail(g.id);
    return a;
  };
  const groupOut = async (id: string): Promise<Group> => {
    const g = (await store.listGroups()).find((x) => x.id === id);
    if (!g) throw new HttpError(404, 'not_found', tr('Grupo no encontrado'));
    return { ...g, fixed: id === 'editores' ? [...cfg.editorEmails] : [] };
  };
  /** The chosen pages may be hidden from this person: only admins get their ids. */
  const settingsFor = async (v: Viewer) => { const s = await store.settings(); return v.isAdmin ? s : { ...s, homePageId: null, archivePageId: null }; };
  /** lowercase, must be a plain address in ALLOWED_DOMAIN */
  const cleanEmail = (raw: unknown): string => {
    const e = String(raw ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(e) || !e.endsWith('@' + cfg.allowedDomain)) throw new HttpError(400, 'bad_email', tr('Correo inválido: debe terminar en @{0}', cfg.allowedDomain));
    return e;
  };

  r.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const bearer = req.get('authorization');
    let who: string;
    if (bearer !== undefined) { // service access (wiki-mcp): acts as X-Acting-User
      const t = /^Bearer (.+)$/i.exec(bearer)?.[1];
      if (!cfg.mcpServiceToken || !t || !sameSecret(t, cfg.mcpServiceToken)) throw new HttpError(401, 'unauthorized', 'Credencial de servicio inválida');
      who = (req.get('x-acting-user') ?? '').trim().toLowerCase();
      if (!who) throw new HttpError(401, 'unauthorized', 'Falta X-Acting-User');
      if (!auth.allowedEmail(who)) throw new HttpError(403, 'forbidden', tr('Usuario no permitido'));
    } else {
      const s = auth.session(req);
      if (!s) throw new HttpError(401, 'unauthorized', tr('Inicia sesión para continuar'));
      who = s.email;
    }
    const groups = new Set(await store.groupsOf(who));
    if (cfg.editorAll || cfg.editorEmails.has(who)) groups.add('editores');
    const role = await roleOf(who, groups);
    const isAdmin = role === 'admin';
    res.locals.service = bearer !== undefined;
    // who may write what is decided per page in the store (Edit/Full on that page); canEdit = may create root pages
    res.locals.viewer = { email: who, role, isAdmin, groups, canEdit: isAdmin || atLeast(levelIn(await store.defaultAccess(), { email: who, isAdmin, groups }), 'edit') } satisfies Viewer;
    if (req.method !== 'GET' && req.method !== 'HEAD' && bearer === undefined && req.get('origin') !== cfg.origin) throw new HttpError(403, 'bad_origin', tr('Origen no permitido'));
    next();
  });
  r.use(express.json({ limit: '5mb' }));

  // ── identity / tree / search
  r.get('/me', async (_req, res) => { const v = viewer(res); res.json({ email: v.email, role: v.role, canEdit: v.canEdit, isAdmin: v.isAdmin, homePageId: await store.homePageId(v), orgName: cfg.orgName, domain: cfg.allowedDomain, settings: await settingsFor(v) }); });
  r.get('/tree', async (_req, res) => res.json(await store.tree(viewer(res))));
  r.get('/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const hits = await store.search(q, viewer(res));
    // finished searches only (the connector and the results page), not every keystroke of the search box
    if (!hits.length && (res.locals.service || req.query.done === '1')) await store.logEmptySearch(q);
    res.json(hits);
  });

  // ── comments sent from the connector, and searches without results
  r.post('/feedback', async (req, res) => { await store.addFeedback(parse(S.feedback, req.body), viewer(res)); res.json({ ok: true }); });
  r.get('/feedback', async (req, res) => {
    const pageId = typeof req.query.pageId === 'string' && req.query.pageId ? req.query.pageId : null;
    if (!pageId) asAdmin(res);
    res.json(await store.listFeedback(pageId, viewer(res)));
  });
  r.patch('/feedback/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) throw new HttpError(400, 'bad_request', tr('Datos inválidos{0}', ''));
    await store.resolveFeedback(id, parse(S.feedbackPatch, req.body).resolved, viewer(res));
    res.json({ ok: true });
  });

  // ── members and page access (admins)
  r.get('/members', async (_req, res) => {
    asAdmin(res);
    const rows = await store.listMembers();
    const out: Member[] = rows.map((m) => ({ ...m, role: cfg.adminEmails.has(m.email) ? 'admin' : m.role, fixed: cfg.adminEmails.has(m.email) }));
    for (const e of cfg.adminEmails) if (!rows.some((m) => m.email === e)) out.push({ email: e, role: 'admin', fixed: true, addedBy: null, addedAt: null });
    res.json(out.sort((a, b) => a.email.localeCompare(b.email)));
  });
  r.put('/members/:email', async (req, res) => {
    const v = asAdmin(res);
    const e = cleanEmail(req.params.email);
    const b = parse(S.member, req.body);
    if (cfg.adminEmails.has(e) && b.role !== 'admin') throw new HttpError(409, 'fixed_admin', tr('Este administrador está fijado en la configuración y no se puede cambiar'));
    await store.setMember(e, b.role, v.email);
    res.json((await store.listMembers()).map((m) => ({ ...m, fixed: cfg.adminEmails.has(m.email) })).find((m) => m.email === e));
  });
  r.delete('/members/:email', async (req, res) => {
    asAdmin(res);
    const e = cleanEmail(req.params.email);
    if (cfg.adminEmails.has(e)) throw new HttpError(409, 'fixed_admin', tr('Este administrador está fijado en la configuración y no se puede quitar'));
    await store.deleteMember(e);
    res.json({ ok: true });
  });
  r.get('/pages/:id/access', async (req, res) => res.json(await store.getAccess(req.params.id, viewer(res))));
  r.put('/pages/:id/access', async (req, res) => {
    const b = parse(S.access, req.body);
    res.json(await store.setAccess(req.params.id, b.access === null ? null : accessOf(b.access), viewer(res)));
  });
  r.get('/access/default', async (_req, res) => res.json(await store.defaultAccess()));
  r.put('/access/default', async (req, res) => { const v = asAdmin(res); res.json(await store.setDefaultAccess(accessOf(req.body), v)); });

  r.put('/settings', async (req, res) => { asAdmin(res); res.json(await store.setSettings(parse(S.settings, req.body), viewer(res))); });

  // ── groups (everyone signed in may list them to share; admins manage)
  r.get('/groups', async (_req, res) => res.json(await Promise.all((await store.listGroups()).map((g) => groupOut(g.id)))));
  r.post('/groups', async (req, res) => { const v = asAdmin(res); res.json(await groupOut(await store.createGroup(parse(S.groupCreate, req.body).name, v.email))); });
  r.patch('/groups/:id', async (req, res) => {
    const v = asAdmin(res);
    const b = parse(S.groupPatch, req.body);
    await store.patchGroup(req.params.id, { name: b.name, members: b.members && [...new Set(b.members.map(cleanEmail))] }, v.email);
    res.json(await groupOut(req.params.id));
  });
  r.delete('/groups/:id', async (req, res) => { asAdmin(res); await store.deleteGroup(req.params.id); res.json({ ok: true }); });

  // ── pages
  r.get('/pages/:id', async (req, res) => res.json(await store.getPage(req.params.id, viewer(res))));
  r.post('/pages', async (req, res) => res.json(await store.createPage(parse(S.pageCreate, req.body), viewer(res))));
  // wiki-mcp edits always keep a version, so each audited change can be reverted (people's autosaves are batched per 10 min)
  r.patch('/pages/:id', async (req, res) => res.json(await store.patchPage(req.params.id, parse(S.pagePatch, req.body) as PageUpdate, viewer(res), res.locals.service ? 'always' : 'auto')));
  r.post('/pages/:id/move', async (req, res) => {
    const b = parse(S.pageMove, req.body);
    await store.movePage(req.params.id, b.parentId, b.afterId, viewer(res));
    res.json({ ok: true });
  });
  r.delete('/pages/:id', async (req, res) => { await store.deletePage(req.params.id, viewer(res)); res.json({ ok: true }); });
  r.get('/pages/:id/versions', async (req, res) => res.json(await store.listVersions(req.params.id, viewer(res))));
  r.get('/pages/:id/versions/:n', async (req, res) => {
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'bad_request', tr('Versión inválida'));
    res.json(await store.getVersion(req.params.id, n, viewer(res)));
  });
  r.post('/pages/:id/restore-version', async (req, res) => { const b = parse(S.restoreVersion, req.body); res.json(await store.restoreVersion(req.params.id, b.version, b.n, viewer(res))); });
  r.get('/trash', async (_req, res) => res.json(await store.trash(viewer(res))));
  r.post('/pages/:id/restore', async (req, res) => { await store.restorePage(req.params.id, viewer(res)); res.json({ ok: true }); });

  r.get('/templates', async (_req, res) => res.json(await store.listTemplates(viewer(res))));
  r.put('/pages/:id/options', async (req, res) => res.json(await store.setPageOptions(req.params.id, parse(S.pageOptions, req.body), viewer(res))));
  r.post('/pages/:id/duplicate', async (req, res) => res.json(await store.duplicatePage(req.params.id, viewer(res))));
  r.post('/pages/:id/apply-template', async (req, res) => res.json(await store.applyTemplate(req.params.id, parse(S.applyTemplate, req.body).templateId, viewer(res))));

  // ── synced blocks
  r.post('/synced', async (req, res) => { const b = parse(S.syncedCreate, req.body); res.json(await store.createSynced(b.pageId, b.content as Block[], viewer(res))); });
  r.get('/synced/:id', async (req, res) => res.json(await store.getSynced(req.params.id, viewer(res))));
  r.patch('/synced/:id', async (req, res) => res.json(await store.patchSynced(req.params.id, parse(S.syncedPatch, req.body) as { version: number; content: Block[] }, viewer(res))));

  // ── databases
  r.get('/databases/:id', async (req, res) => {
    const d = await store.getDatabase(req.params.id, viewer(res));
    res.json(req.query.display === '1' ? { ...d, display: await store.displayOf(d, viewer(res)) } : d);
  });
  r.get('/databases', async (_req, res) => res.json(await store.listDatabases(viewer(res))));
  r.post('/databases', async (req, res) => res.json(await store.createDatabase(parse(S.dbCreate, req.body).pageId, viewer(res))));
  r.post('/databases/:id/duplicate', async (req, res) => res.json(await store.duplicateDatabase(req.params.id, parse(S.dbCreate, req.body).pageId, viewer(res))));
  r.patch('/databases/:id', async (req, res) => res.json(await store.patchDatabase(req.params.id, parse(S.dbPatch, req.body) as DatabaseUpdate, viewer(res))));
  r.post('/databases/:id/rows', async (req, res) => res.json(await store.createRow(req.params.id, parse(S.rowCreate, req.body), viewer(res))));
  r.post('/databases/:id/rows/bulk', async (req, res) => res.json({ ids: await store.createRows(req.params.id, parse(S.rowsCreate, req.body).rows, viewer(res)) }));
  r.post('/databases/:id/rows/delete', async (req, res) => { await store.deleteRows(req.params.id, parse(S.rowsDelete, req.body).ids, viewer(res)); res.json({ ok: true }); });
  r.patch('/rows/:id', async (req, res) => res.json(await store.patchRow(req.params.id, parse(S.rowPatch, req.body) as RowUpdate, viewer(res))));
  r.post('/rows/:id/move', async (req, res) => { await store.moveRow(req.params.id, parse(S.rowMove, req.body).afterId, viewer(res)); res.json({ ok: true }); });
  r.delete('/rows/:id', async (req, res) => { await store.deleteRow(req.params.id, viewer(res)); res.json({ ok: true }); });
  r.post('/rows/:id/restore', async (req, res) => { await store.restoreRow(req.params.id, viewer(res)); res.json({ ok: true }); });

  // ── files
  // any type is accepted: only INLINE types are ever shown in the browser, the rest is served as a sandboxed download
  r.post('/files', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
    const type = (req.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const name = typeof req.query.name === 'string' ? req.query.name.replace(/[\x00-\x1f/\\]/g, '').slice(0, 200) || null : null;
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'bad_request', tr('Archivo vacío'));
    const pageId = typeof req.query.pageId === 'string' && req.query.pageId ? req.query.pageId : null;
    res.json({ url: `file:${await store.insertUpload(type, req.body, pageId, viewer(res), name)}` });
  });

  r.get('/files/:id', async (req, res) => {
    const f = await store.getFile(req.params.id, viewer(res));
    if (!f) throw new HttpError(404, 'not_found', tr('Archivo no encontrado'));
    const type = f.contentType ?? '';
    const body = f.data;
    if (!body) throw new HttpError(404, 'not_found', tr('Archivo no encontrado'));
    if (INLINE.test(type)) return void res.set({ ...FILE_HEADERS, 'Content-Type': type }).send(body);
    res.set({ ...FILE_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Disposition': f.name ? `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` : 'attachment' }).send(body);
  });

  r.use((_req, _res, next) => next(new HttpError(404, 'not_found', tr('Ruta no encontrada'))));
  return r;
}

/** JSON errors for /api. */
export const apiErrorHandler: express.ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  if (err?.type === 'entity.too.large') return void res.status(413).json({ error: 'too_large', message: tr('El contenido es demasiado grande') });
  if (err?.type === 'entity.parse.failed' || err?.status === 400) return void res.status(400).json({ error: 'bad_request', message: tr('JSON inválido') });
  console.error('api error:', err?.message ?? err);
  res.status(500).json({ error: 'internal', message: tr('Error interno del servidor') });
};
