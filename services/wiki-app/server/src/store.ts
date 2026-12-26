import { computeFormula, formulaText } from '../../shared/formula.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Access, Block, Column, DatabaseSummary, Crumb, Database, DbView, Feedback, Group, Level, Page, PageAccess, PageProps, Role, Row, Settings, SyncedBlock, CellValue, TrashItem, TreeItem, VersionDetail, VersionInfo } from '../../shared/contract.ts';
import { DEFAULT_ACCESS, atLeast, effective, levelIn, levelOf } from './access.ts';
import { HttpError } from './errors.ts';
import { cloneData, idsIn, remap, type Ids } from './clone.ts';
import { shapeCell } from './cells.ts';
import { blocksText, editDistance, fold, fixCodeStyles, rowText, searchTextOf, stem } from './text.ts';
import { tr } from '../../shared/i18n.ts';

type Db = Pool | PoolClient;
const iso = (d: Date) => d.toISOString();
const json = (v: unknown) => JSON.stringify(v);
const notFound = (what: string) => new HttpError(404, 'not_found', tr('{0} no encontrada', what));
const locked = () => new HttpError(403, 'locked', tr('Esta página está bloqueada y no se puede editar'));
const noEdit = () => new HttpError(403, 'forbidden', tr('No tienes permiso para editar esta página'));
const needFull = () => new HttpError(403, 'forbidden', tr('Mover esta página a un lugar con otro acceso necesita acceso completo a ella'));
const same = (a: Access, b: Access) => JSON.stringify(a) === JSON.stringify(b);

/** Who is asking, resolved per request. role 'editor' = member of the Editores group; canEdit = may create root pages
 *  (Edit in the workspace default). What they may do on a page comes from its access (see access.ts). */
export interface Viewer { email: string; role: Role; isAdmin: boolean; canEdit: boolean; groups: ReadonlySet<string> }
type Link = { id: string; title: string; icon: string; locked: boolean; deleted: boolean; access: Access | null };
const chainOf = (a: { access: Access | null }[]) => a.map((x) => x.access);

export interface PageUpdate { version: number; title?: string; icon?: string; props?: PageProps; content?: Block[] }
export interface DatabaseUpdate { version: number; title?: string; columns?: Column[]; views?: DbView[]; defaultTemplate?: string | null }
export interface RowUpdate { version: number; cells?: Record<string, CellValue>; icon?: string; content?: Block[] }
export interface SearchHit { id: string; title: string; icon: string; path: string; snippet: string; rowId?: string }

export const MAX_COPY_PAGES = 200;
export const FEEDBACK_PER_HOUR = 20;

const STOPWORDS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'en', 'a', 'al', 'un', 'una', 'para', 'por', 'con', 'que', 'se', 'su', 'sus', 'es']);

// tests set VERSION_SNAPSHOT_MS=0 to snapshot every save
const windowMs = () => Number(process.env.VERSION_SNAPSHOT_MS ?? 600_000);

export function createStore(pool: Pool) {
  async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('begin');
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** self first, then parent, grandparent… (cycle-safe) */
  async function ancestry(db: Db, id: string): Promise<Link[]> {
    const r = await db.query(
      `with recursive anc(id, parent_id, locked, title, icon, deleted, access, depth) as (
         select id, parent_id, locked, title, icon, deleted_at is not null, access, 0 from pages where id = $1
         union all
         select p.id, p.parent_id, p.locked, p.title, p.icon, p.deleted_at is not null, p.access, a.depth + 1
           from pages p join anc a on p.id = a.parent_id where a.depth < 200)
       select id, title, icon, locked, deleted, access from anc order by depth`,
      [id],
    );
    return r.rows;
  }

  /** Workspace default access (app_meta 'default_access'), used where no page in the chain has its own. */
  async function defaultAccess(db: Db = pool): Promise<Access> {
    const v = (await db.query(`select value from app_meta where key = 'default_access'`)).rows[0]?.value;
    return v ? JSON.parse(v) : DEFAULT_ACCESS;
  }

  async function settings(db: Db = pool): Promise<Settings> {
    const v = (await db.query(`select value from app_meta where key = 'settings'`)).rows[0]?.value;
    return { homePageId: null, archivePageId: null, labels: {}, ...(v ? JSON.parse(v) : {}) };
  }

  /** The viewer's level on every page (trash included). One pass over all pages. */
  async function levels(db: Db, v: Viewer): Promise<Map<string, Level>> {
    const rows = (await db.query('select id, parent_id, access from pages')).rows;
    const def = await defaultAccess(db);
    const byId = new Map<string, any>(rows.map((r) => [r.id, r]));
    const memo = new Map<string, Access>();
    const eff = (id: string, d = 0): Access => {
      const r = byId.get(id);
      if (!r || d > 200) return def;
      const hit = memo.get(id);
      if (hit) return hit;
      const e: Access = r.access ?? (r.parent_id ? eff(r.parent_id, d + 1) : def);
      memo.set(id, e);
      return e;
    };
    return new Map(rows.map((r) => [r.id, levelIn(eff(r.id), v)]));
  }
  /** Ids the viewer cannot see. Nothing for admins. */
  async function hiddenIds(db: Db, v: Viewer): Promise<string[]> {
    if (v.isAdmin) return [];
    return [...(await levels(db, v))].filter(([, l]) => l === 'none').map(([id]) => id);
  }

  /** 404 unless the page is live and the viewer can see it; returns its ancestry and the viewer's level. */
  async function pageLevel(db: Db, id: string, v: Viewer): Promise<{ a: Link[]; level: Level; def: Access }> {
    const a = await ancestry(db, id);
    if (!a.length || a[0].deleted) throw notFound(tr('Página'));
    const def = await defaultAccess(db);
    const level = levelOf(chainOf(a), def, v);
    if (level === 'none') throw notFound(tr('Página'));
    return { a, level, def };
  }
  /** 404 when missing/in trash/invisible, 403 without Edit or when it or an ancestor is locked. */
  async function assertWritablePage(db: Db, id: string, v: Viewer): Promise<{ a: Link[]; level: Level; def: Access }> {
    const r = await pageLevel(db, id, v);
    if (!atLeast(r.level, 'edit')) throw noEdit();
    if (r.a.some((x) => x.locked)) throw locked();
    return r;
  }
  const assertVisiblePage = pageLevel;


  /** Shape-checks the cells being written and, for files and relations, that every NEW id exists and is visible to the viewer.
   *  Ids already stored in the cell stay allowed (a row linked by an admin must survive an editor's edit). Unknown column ids pass through. */
  async function checkCells(db: Db, v: Viewer, columns: Column[], cells: Record<string, CellValue>, current: Record<string, CellValue> = {}): Promise<Record<string, CellValue>> {
    const out: Record<string, CellValue> = {};
    let hidden: Set<string> | null = null;
    const seeing = async (pageId: string | null) => { if (!pageId || v.isAdmin) return true; hidden ??= new Set(await hiddenIds(db, v)); return !hidden.has(pageId); };
    for (const [id, raw] of Object.entries(cells)) {
      const col = columns.find((c) => c.id === id);
      if (!col) { out[id] = raw; continue; }
      const val = shapeCell(col, raw);
      if (col.type === 'files' || col.type === 'relation') {
        const old = new Set(Array.isArray(current[id]) ? (current[id] as string[]) : []);
        const fresh = (val as string[]).filter((x) => !old.has(x));
        if (fresh.length && col.type === 'files') {
          const rows = (await db.query('select id, page_id from files where id = any($1::text[])', [fresh])).rows;
          for (const f of fresh) { const r = rows.find((x) => x.id === f); if (!r || !(await seeing(r.page_id))) throw new HttpError(400, 'bad_cell', tr('Archivo no encontrado en «{0}»', col.name.slice(0, 60))); }
        }
        if (fresh.length && col.type === 'relation') {
          if (!col.relationDb) throw new HttpError(400, 'bad_cell', tr('Elige primero la base de datos relacionada de «{0}»', col.name.slice(0, 60)));
          const rows = (await db.query('select r.id, d.page_id from db_rows r join databases d on d.id = r.database_id join pages p on p.id = d.page_id where r.id = any($1::text[]) and r.database_id = $2 and r.deleted_at is null and not r.template and p.deleted_at is null', [fresh, col.relationDb])).rows;
          for (const f of fresh) { const r = rows.find((x) => x.id === f); if (!r || !(await seeing(r.page_id))) throw new HttpError(400, 'bad_cell', tr('La fila relacionada no existe o no tienes acceso («{0}»)', col.name.slice(0, 60))); }
        }
      }
      out[id] = val;
    }
    return out;
  }

  async function reindexRows(databaseId: string): Promise<void> {
    const cols = (await pool.query('select columns from databases where id = $1', [databaseId])).rows[0]?.columns ?? [];
    const rows = (await pool.query('select id, cells from db_rows where database_id = $1 and deleted_at is null', [databaseId])).rows;
    for (let i = 0; i < rows.length; i += 500) {
      const b = rows.slice(i, i + 500);
      await pool.query('update db_rows t set search_text = v.s from (select unnest($1::text[]) id, unnest($2::text[]) s) v where t.id = v.id', [b.map((x) => x.id), b.map((x) => fold(rowText(cols, x.cells)))]);
    }
  }

  async function buildPage(db: Db, row: any, v: Viewer): Promise<Page> {
    const [anc, kids, def] = await Promise.all([
      ancestry(db, row.id),
      db.query('select id, title, icon, access from pages where parent_id = $1 and deleted_at is null order by sort, id', [row.id]),
      defaultAccess(db),
    ]);
    const chain = chainOf(anc);
    const level = levelOf(chain, def, v);
    const isLocked = anc.some((a) => a.locked);
    const crumbs: Crumb[] = anc.slice(1).map((a, i) => ({ a, i })).filter(({ i }) => levelOf(chain.slice(i + 1), def, v) !== 'none').map(({ a }) => ({ id: a.id, title: a.title, icon: a.icon })).reverse();
    return {
      id: row.id,
      parentId: row.parent_id,
      title: row.title,
      icon: row.icon,
      props: row.props,
      content: fixCodeStyles(row.content),
      children: kids.rows.filter((k) => levelOf([k.access, ...chain], def, v) !== 'none').map((k) => ({ id: k.id, title: k.title, icon: k.icon })),
      crumbs,
      readOnly: !atLeast(level, 'edit') || isLocked,
      ...(row.access?.everyone === 'none' && v.isAdmin ? { restricted: true as const } : {}),
      level,
      ...(v.isAdmin || (level === 'full' && !isLocked) ? { canShare: true as const } : {}),
      ...(row.template ? { template: true as const } : {}),
      ...(row.full_width ? { fullWidth: true as const } : {}),
      version: row.version,
      updatedAt: iso(row.updated_at),
      updatedBy: row.updated_by,
    };
  }

  /** Search text of a page. Synced blocks count only on the page that owns them: elsewhere they would show up to people who cannot see that page. */
  async function pageSearch(db: Db, id: string, title: string, content: unknown, props: Record<string, unknown>): Promise<string> {
    const ids = [...idsIn(content, 'synced', 'syncId')];
    const own = ids.length ? (await db.query('select content from synced_blocks where id = any($1::text[]) and page_id = $2', [ids, id])).rows.flatMap((x) => x.content) : [];
    return searchTextOf(title, own.length ? [...(content as unknown[]), ...own] : content, props);
  }

  /** Copies the page `rootId` and the subpages the viewer can see. `into` = an existing page that receives the root's content (templates); otherwise a new page after the original. */
  async function copyPages(c: PoolClient, rootId: string, v: Viewer, into?: string): Promise<string> {
    const all = (await c.query(
      `with recursive s as (select id, 0 as depth from pages where id = $1 union all select p.id, s.depth + 1 from pages p join s on p.parent_id = s.id where p.deleted_at is null and s.depth < 100)
       select p.* from pages p join s on s.id = p.id order by s.depth, p.sort`, [rootId])).rows;
    const lv = await levels(c, v);
    const ids: Ids = new Map([[rootId, into ?? randomUUID()]]);
    const pages = all.filter((p) => { // parents come first: a hidden page takes its subpages with it
      if (p.id !== rootId) { if (!ids.has(p.parent_id) || lv.get(p.id) === 'none') return false; ids.set(p.id, randomUUID()); }
      return true;
    });
    if (pages.length > MAX_COPY_PAGES) throw new HttpError(400, 'too_many', tr('Esta página tiene demasiadas subpáginas para copiarla (máximo {0})', MAX_COPY_PAGES));
    const root = pages[0];
    const sort = into ? 0 : await sortAfter(c, 'pages', PAGE_SCOPE, root.parent_id, rootId);
    for (const p of pages) if (p.id !== rootId || !into) await c.query('insert into pages (id, parent_id, sort, icon, full_width, access, updated_by) values ($1, $2, $3, $4, $5, $6, $7)',
      [ids.get(p.id), p.id === rootId ? root.parent_id : ids.get(p.parent_id), p.id === rootId ? sort : p.sort, p.icon, p.full_width, p.access ? json(p.access) : null, v.email]);
    await cloneData(c, pages.map((p) => p.content), pages.map((p) => p.id), ids, v.email, true);
    for (const p of pages) {
      const id = ids.get(p.id)!, content = remap(p.content, ids);
      const mine = into && p.id === rootId ? (await c.query('select title, full_width from pages where id = $1', [id])).rows[0] : null;
      const title = mine ? mine.title || p.title : p.id === rootId && p.title ? tr('{0} (copia)', p.title) : p.title;
      await c.query('update pages set title = $2, icon = $3, props = $4, content = $5, full_width = $6, search_text = $7, updated_by = $8, updated_at = now(), version = version + $9 where id = $1',
        [id, title, p.icon, json(p.props), json(content), p.full_width || !!mine?.full_width, await pageSearch(c, id, title, content, p.props), v.email, mine ? 1 : 0]);
    }
    return ids.get(rootId)!;
  }

  /** Sort value to insert/move an item after `afterId` (null = first, undefined = last) among its live siblings. */
  async function sortAfter(c: PoolClient, table: 'pages' | 'db_rows', scope: string, scopeParam: string | null, afterId: string | null | undefined, selfId = ''): Promise<number> {
    const read = async () => (await c.query(`select id, sort from ${table} where ${scope} and deleted_at is null and id <> $2 order by sort, id`, [scopeParam, selfId])).rows as { id: string; sort: number }[];
    let sibs = await read();
    if (afterId === undefined) return sibs.length ? sibs[sibs.length - 1].sort + 1 : 1;
    const at = afterId === null ? -1 : sibs.findIndex((s) => s.id === afterId);
    if (afterId !== null && at < 0) throw new HttpError(400, 'bad_request', tr('afterId no es un hermano de destino'));
    if (at >= 0 && at + 1 < sibs.length && sibs[at + 1].sort - sibs[at].sort < 1e-9) {
      await c.query(`update ${table} t set sort = v.s from (select unnest($1::text[]) id, unnest($2::float8[]) s) v where t.id = v.id`, [sibs.map((s) => s.id), sibs.map((_, i) => i + 1)]);
      sibs = await read();
    }
    const lo = at >= 0 ? sibs[at].sort : null;
    const hi = at + 1 < sibs.length ? sibs[at + 1].sort : null;
    return lo === null && hi === null ? 1 : lo === null ? hi! - 1 : hi === null ? lo + 1 : (lo + hi) / 2;
  }

  /** 400 unless every group in the access exists. */
  async function assertGroups(db: Db, a: Access): Promise<void> {
    const ids = a.grants.filter((g) => g.type === 'group').map((g) => g.id);
    if (!ids.length) return;
    const found = new Set((await db.query('select id from groups where id = any($1::text[])', [ids])).rows.map((x) => x.id));
    if (ids.some((x) => !found.has(x))) throw new HttpError(400, 'bad_group', tr('Ese grupo no existe'));
  }

  const PAGE_SCOPE = 'parent_id is not distinct from $1';

  // ───────────── pages ─────────────
  const store = {
    tx,

    async tree(v: Viewer): Promise<TreeItem[]> {
      const lv = await levels(pool, v);
      const all = (await pool.query('select id, parent_id, title, icon, access, locked from pages where deleted_at is null order by sort, id')).rows;
      const byId = new Map<string, any>(all.map((x) => [x.id, x]));
      const lockMemo = new Map<string, boolean>();
      const isLocked = (id: string, d = 0): boolean => { // a locked ancestor (99 Archivo) makes the page read-only
        const x = byId.get(id);
        if (!x || d > 200) return false;
        if (!lockMemo.has(id)) lockMemo.set(id, x.locked || (x.parent_id ? isLocked(x.parent_id, d + 1) : false));
        return lockMemo.get(id)!;
      };
      const r = { rows: all.filter((x) => lv.get(x.id) !== 'none') };
      const items = new Map<string, TreeItem>(r.rows.map((x) => [x.id, {
        id: x.id, title: x.title, icon: x.icon, children: [],
        ...(x.access?.everyone === 'none' && v.isAdmin ? { restricted: true as const } : {}),
        ...(atLeast(lv.get(x.id)!, 'edit') && !isLocked(x.id) ? { editable: true as const } : {}),
      }]));
      const roots: TreeItem[] = [];
      // a page shared under a parent the viewer cannot see goes to the top (Notion's "Shared")
      for (const x of r.rows) {
        const parent = x.parent_id ? items.get(x.parent_id) : undefined;
        (parent ? parent.children : roots).push(items.get(x.id)!);
      }
      return roots;
    },

    async homePageId(v: Viewer): Promise<string | null> {
      const r = await pool.query(
        `select id from pages where deleted_at is null and (id = $2 or parent_id is null) and id <> all($1::text[])
         order by (id = $2) desc, sort, id limit 1`,
        [await hiddenIds(pool, v), (await settings()).homePageId ?? ''],
      );
      return r.rows[0]?.id ?? null;
    },

    async getPage(id: string, v: Viewer): Promise<Page> {
      const r = await pool.query('select * from pages where id = $1 and deleted_at is null', [id]);
      if (!r.rows[0]) throw notFound(tr('Página'));
      await assertVisiblePage(pool, id, v);
      return buildPage(pool, r.rows[0], v);
    },

    async createPage(i: { parentId: string | null; title?: string; icon?: string; afterId?: string | null }, v: Viewer): Promise<Page> {
      const email = v.email;
      const id = await tx(async (c) => {
        if (i.parentId) await assertWritablePage(c, i.parentId, v);
        else if (!v.canEdit) throw noEdit();
        const sort = await sortAfter(c, 'pages', PAGE_SCOPE, i.parentId, i.afterId);
        const title = i.title ?? '';
        const nid = randomUUID();
        await c.query(
          `insert into pages (id, parent_id, sort, title, icon, updated_by, search_text) values ($1, $2, $3, $4, $5, $6, $7)`,
          [nid, i.parentId, sort, title, i.icon ?? '', email, fold(title)],
        );
        return nid;
      });
      return store.getPage(id, v);
    },

    async patchPage(id: string, u: PageUpdate, v: Viewer, snapshot: 'auto' | 'always' = 'auto'): Promise<Page> {
      const email = v.email;
      const out = await tx(async (c) => {
        const cur = (await c.query('select * from pages where id = $1 and deleted_at is null for update', [id])).rows[0];
        if (!cur) throw notFound(tr('Página'));
        await assertWritablePage(c, id, v);
        if (cur.version !== u.version) return { conflict: cur };
        // Like Notion, one snapshot per person per 10 minutes: autosave states of the same editing session are skipped.
        const recent = snapshot === 'auto' && cur.updated_by === email && Date.now() - new Date(cur.updated_at).getTime() < windowMs()
          && (await c.query(`select 1 from page_versions where page_id = $1 and saved_at > now() - make_interval(secs => $2::float8) limit 1`, [id, windowMs() / 1000])).rowCount;
        if (!recent) await c.query(
          `insert into page_versions (page_id, version, title, icon, props, content, "at", "by") values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, cur.version, cur.title, cur.icon, json(cur.props), json(cur.content), cur.updated_at, cur.updated_by],
        );
        const title = u.title ?? cur.title;
        const content = fixCodeStyles(u.content ?? cur.content);
        const r = await c.query(
          `update pages set title = $2, icon = $3, props = $4, content = $5, search_text = $6, version = version + 1, updated_at = now(), updated_by = $7
           where id = $1 returning *`,
          [id, title, u.icon ?? cur.icon, json(u.props ?? cur.props), json(content), await pageSearch(c, id, title, content, u.props ?? cur.props), email],
        );
        return { row: r.rows[0] };
      });
      if ('conflict' in out) throw new HttpError(409, 'conflict', tr('La página cambió mientras la editabas'), { current: await buildPage(pool, out.conflict, v) });
      return buildPage(pool, out.row, v);
    },

    async movePage(id: string, parentId: string | null, afterId: string | null | undefined, v: Viewer): Promise<void> {
      await tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340002)');
        const { a: me, level, def } = await assertWritablePage(c, id, v);
        let to = def; // the access it would inherit at the new place
        if (parentId !== null) {
          if (parentId === id) throw new HttpError(400, 'cycle', tr('Una página no puede moverse dentro de sí misma'));
          const { a: dest } = await assertWritablePage(c, parentId, v);
          if (dest.some((a) => a.id === id)) throw new HttpError(400, 'cycle', tr('No se puede mover una página dentro de una de sus subpáginas'));
          to = effective(chainOf(dest), def);
        } else if (!v.canEdit) throw noEdit();
        // moving changes who can see a page that inherits (and its subpages): only with Full access
        if (!me[0].access && !same(effective(chainOf(me.slice(1)), def), to) && level !== 'full') throw needFull();
        const sort = await sortAfter(c, 'pages', PAGE_SCOPE, parentId, afterId, id);
        await c.query('update pages set parent_id = $2, sort = $3 where id = $1', [id, parentId, sort]);
      });
    },

    async deletePage(id: string, v: Viewer): Promise<void> {
      const email = v.email;
      await tx(async (c) => {
        await assertWritablePage(c, id, v);
        // one statement → one timestamp: restore finds "the subtree deleted with it" by that value
        await c.query(
          `with recursive s as (select id from pages where id = $1 union all select p.id from pages p join s on p.parent_id = s.id)
           update pages set deleted_at = now(), deleted_by = $2 where id in (select id from s) and deleted_at is null`,
          [id, email],
        );
      });
    },

    /** Settings of a page that are not its content: they do not make a new version, so they never clash with someone who is writing. */
    async setPageOptions(id: string, u: { template?: boolean; fullWidth?: boolean }, v: Viewer): Promise<Page> {
      await assertWritablePage(pool, id, v);
      await pool.query('update pages set template = coalesce($2, template), full_width = coalesce($3, full_width) where id = $1', [id, u.template ?? null, u.fullWidth ?? null]);
      return store.getPage(id, v);
    },

    /** A copy next to the original, with its subpages, databases and files. It keeps the access the original has. */
    async duplicatePage(id: string, v: Viewer): Promise<Page> {
      const nid = await tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340002)');
        const { a } = await assertWritablePage(c, id, v);
        if (a[1]) await assertWritablePage(c, a[1].id, v);
        else if (!v.canEdit) throw noEdit();
        return copyPages(c, id, v);
      });
      return store.getPage(nid, v);
    },

    async listTemplates(v: Viewer): Promise<Crumb[]> {
      const r = await pool.query('select id, title, icon from pages where template and deleted_at is null and id <> all($1::text[]) order by title, id limit 100', [await hiddenIds(pool, v)]);
      return r.rows;
    },

    /** Fills an empty page with a template. The page keeps its own place and access, and its title if it has one. */
    async applyTemplate(id: string, templateId: string, v: Viewer): Promise<Page> {
      await tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340002)');
        const cur = (await c.query('select content from pages where id = $1 and deleted_at is null for update', [id])).rows[0];
        if (!cur) throw notFound(tr('Página'));
        await assertWritablePage(c, id, v);
        await pageLevel(c, templateId, v);
        if (!(await c.query('select 1 from pages where id = $1 and template', [templateId])).rowCount) throw new HttpError(400, 'not_template', tr('Esa página ya no es una plantilla'));
        if (id === templateId || blocksText(cur.content) || (cur.content as Block[]).some((b) => b.type !== 'paragraph')) throw new HttpError(400, 'not_empty', tr('La página ya tiene contenido'));
        await copyPages(c, templateId, v, id);
      });
      return store.getPage(id, v);
    },

    // ───────────── history ─────────────
    async listVersions(id: string, v: Viewer): Promise<VersionInfo[]> {
      await assertVisiblePage(pool, id, v);
      const r = await pool.query('select version, title, "at", "by" from page_versions where page_id = $1 order by version desc limit 100', [id]);
      return r.rows.map((x) => ({ n: x.version, title: x.title, updatedAt: iso(x.at), updatedBy: x.by }));
    },
    async getVersion(id: string, n: number, v: Viewer): Promise<VersionDetail> {
      await assertVisiblePage(pool, id, v);
      const x = (await pool.query('select * from page_versions where page_id = $1 and version = $2', [id, n])).rows[0];
      if (!x) throw notFound(tr('Versión'));
      return { n: x.version, title: x.title, icon: x.icon, props: x.props, content: fixCodeStyles(x.content), updatedAt: iso(x.at), updatedBy: x.by };
    },
    async restoreVersion(id: string, version: number, n: number, viewer: Viewer): Promise<Page> {
      const v = await store.getVersion(id, n, viewer);
      return store.patchPage(id, { version, title: v.title, icon: v.icon, props: v.props, content: v.content }, viewer, 'always');
    },

    // ───────────── trash ─────────────
    async trash(v: Viewer): Promise<TrashItem[]> {
      const r = await pool.query(
        `select p.id, p.title, p.icon, p.deleted_at, p.deleted_by, coalesce(par.title, '') as parent_title
           from pages p left join pages par on par.id = p.parent_id
          where p.deleted_at is not null and (par.id is null or par.deleted_at is null or par.deleted_at <> p.deleted_at) and p.id <> all($1::text[])
          order by p.deleted_at desc, p.id limit 200`,
        [await hiddenIds(pool, v)],
      );
      return r.rows.map((x) => ({ id: x.id, title: x.title, icon: x.icon, deletedAt: iso(x.deleted_at), deletedBy: x.deleted_by ?? '', parentTitle: x.parent_title }));
    },
    async restorePage(id: string, v: Viewer): Promise<void> {
      await tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340002)');
        const p = (await c.query('select id, parent_id, deleted_at, access from pages where id = $1 for update', [id])).rows[0];
        if (!p || !p.deleted_at) throw notFound(tr('Página en la papelera'));
        const mine = await ancestry(c, id);
        const def = await defaultAccess(c);
        const level = levelOf(chainOf(mine), def, v);
        if (level === 'none') throw notFound(tr('Página en la papelera'));
        if (!atLeast(level, 'edit')) throw noEdit();
        let parent: string | null = null; // back under its parent if that is live (same access as before), else at the root
        if (p.parent_id) {
          const a = await ancestry(c, p.parent_id);
          if (a.length && !a.some((x) => x.deleted)) { if (a.some((x) => x.locked)) throw locked(); parent = p.parent_id; }
        }
        if (parent === null && level !== 'full') {
          if (!v.canEdit) throw noEdit();
          if (!p.access && !same(effective(chainOf(mine.slice(1)), def), def)) throw needFull();
        }
        const sort = await sortAfter(c, 'pages', PAGE_SCOPE, parent, undefined, id);
        await c.query(
          `with recursive s as (select id from pages where id = $1 union all select p.id from pages p join s on p.parent_id = s.id where p.deleted_at = (select deleted_at from pages where id = $1))
           update pages set deleted_at = null, deleted_by = null where id in (select id from s)`,
          [id],
        );
        await c.query('update pages set parent_id = $2, sort = $3 where id = $1', [id, parent, sort]);
      });
    },

    /**
     * Search = pages + database rows. Every word must appear (any order, substring, plural-tolerant, accents/case ignored).
     * Ranked by title (exact > starts with > word > contains) over body-only matches, closer to the root first, "99. Archivo" last.
     * With few hits it also tries page titles with typos (edit distance 1-2).
     * If nothing has every word (long questions from AI agents), the pages with the most of them: at least half, never fewer than 2.
     */
    async search(q: string, v: Viewer): Promise<SearchHit[]> {
      const needle = fold(q.trim().slice(0, 200));
      if (!needle) return [];
      const typed = needle.split(/\s+/).filter(Boolean).slice(0, 8);
      const words = typed.filter((w) => !STOPWORDS.has(w)).length ? typed.filter((w) => !STOPWORDS.has(w)) : typed; // "política de vacaciones" = política + vacaciones
      const terms = words.map(stem);
      const likes = terms.map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
      const hidden = await hiddenIds(pool, v);
      const hiddenSet = new Set(hidden);
      const archiveId = (await settings()).archivePageId;
      const all = await pool.query('select id, parent_id, title from pages where deleted_at is null');
      const byId = new Map<string, { id: string; parent_id: string | null; title: string }>(all.rows.map((r) => [r.id, r]));
      /** folded titles of the ancestors, so "política vacaciones" finds Vacaciones inside Políticas y prestaciones */
      const ancMemo = new Map<string, string>();
      const ancText = (id: string, d = 0): string => {
        const hit = ancMemo.get(id);
        if (hit !== undefined) return hit;
        const par = byId.get(id)?.parent_id;
        const r = par && d < 100 ? `${ancText(par, d + 1)} ${fold(byId.get(par)?.title ?? '')}` : '';
        ancMemo.set(id, r);
        return r;
      };
      const covered = terms.map((t) => all.rows.filter((r) => ancText(r.id).includes(t)).map((r) => r.id));
      // how often the words occur in the body: cheap relevance among pages that match only in the body
      const tf = terms.map((t, i) => `(length(search_text) - length(replace(search_text, $${i + 2}, ''))) / ${Math.max(1, t.length)}`).join(' + ');
      const n = terms.length;
      const cov: string[][] = [];
      const ok = terms.map((_, i) => { if (!covered[i].length) return `search_text like $${i + 2 + n}`; cov.push(covered[i]); return `(search_text like $${i + 2 + n} or id = any($${1 + 2 * n + cov.length}::text[]))`; }).map((c) => `(${c})::int`).join(' + ');
      /** pages and rows with at least `need` of the words */
      const find = (need: number) => Promise.all([
        pool.query(`select * from (select id, title, ${tf} as tf, ${ok} as found from pages where deleted_at is null and id <> all($1::text[])) x where found >= ${need} order by found desc limit 3000`, [hidden, ...terms, ...likes, ...cov]),
        pool.query(
          `select r.id, r.icon, r.cells, d.page_id, d.columns, m.found
             from db_rows r join databases d on d.id = r.database_id join pages p on p.id = d.page_id
             cross join lateral (select count(*)::int as found from unnest($1::text[]) w where r.search_text like w) m
            where r.deleted_at is null and not r.template and p.deleted_at is null and p.id <> all($2::text[]) and m.found >= ${need} order by m.found desc limit 500`,
          [likes, hidden],
        ),
      ]);
      /** visible ancestors' titles (root first), depth, and whether it is the archive page or lives under it */
      const chain = (id: string) => {
        const names: string[] = [];
        let archived = id === archiveId;
        for (let p = byId.get(id)?.parent_id, n = 0; p && n < 100; p = byId.get(p)?.parent_id, n++) { archived ||= p === archiveId; if (!hiddenSet.has(p)) names.unshift(byId.get(p)?.title ?? ''); }
        return { path: names.join(' / '), depth: names.length, archived };
      };
      const wordAt = (t: string, x: string) => new RegExp(`(^|[^a-z0-9\u00f1])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(x);
      /** title match beats body-only match; closer to the root and shorter titles win ties; the archive goes last */
      const rank = (title: string, tfv: number, pageId: string, rowPenalty = 0) => {
        const ft = fold(title).trim();
        const inWord = terms.filter((t) => wordAt(t, ft)).length;
        const inTitle = terms.filter((t) => ft.includes(t)).length;
        const anc = ancText(pageId);
        const inPath = terms.filter((t) => ft.includes(t) || anc.includes(t)).length;
        let s: number;
        if (ft === needle || ft.split(/\s+/).map(stem).join(' ') === terms.join(' ')) s = 1000;
        else if (inTitle === terms.length) s = ft.startsWith(terms[0]) ? 800 : inWord === terms.length ? 650 : 450;
        else if (inPath === terms.length && inTitle > 0) s = 480 + inWord * 20; // the words are in the title and in the folders above it
        else s = 100 + inWord * 60 + (inTitle - inWord) * 25 + Math.min(40, Math.log2(1 + tfv) * 8);
        const c = chain(pageId);
        return { score: s - Math.min(ft.length, 100) / 10 - Math.min(c.depth * 6, 60) - (c.archived ? 300 : 0) - rowPenalty, path: c.path };
      };
      type Cand = { id: string; rowId?: string; title: string; icon?: string; score: number; path: string; text?: string };
      const toCands = ([pageRes, rowRes]: Awaited<ReturnType<typeof find>>): Cand[] => {
        const less = (found: number) => (n - found) * 200; // 0 when every word is there
        const pageCands: Cand[] = pageRes.rows.map((r) => { const k = rank(r.title, Number(r.tf), r.id); return { id: r.id, title: r.title, path: k.path, score: k.score - less(r.found) }; });
        const rowCands: Cand[] = rowRes.rows.map((r) => {
          const title = String(r.cells?.[r.columns?.[0]?.id] ?? '');
          const k = rank(title, 1, r.page_id, 250);
          return { id: r.page_id, rowId: r.id, title, icon: r.icon, score: k.score - less(r.found), path: [k.path, byId.get(r.page_id)?.title ?? ''].filter(Boolean).join(' / '), text: rowText(r.columns, r.cells) };
        }).sort((a, b) => b.score - a.score).slice(0, 15); // a big table must not flood the list
        return [...pageCands, ...rowCands];
      };
      const cands = toCands(await find(n));
      // typos: with few results, page titles where every typed word is 1-2 edits away from a title word
      if (cands.length < 3) {
        const have = new Set(cands.map((c) => c.id));
        const k = (w: string) => (w.length >= 9 ? 2 : w.length >= 5 ? 1 : 0);
        for (const p of all.rows) {
          if (hiddenSet.has(p.id) || have.has(p.id)) continue;
          const tw = fold(p.title).split(/[^a-z0-9\u00f1]+/).filter(Boolean);
          if (!tw.length) continue;
          let d = 0;
          for (const w of words) {
            const m = Math.min(...[w, stem(w)].flatMap((y) => tw.map((x) => Math.min(editDistance(y, x, k(w)), editDistance(y, stem(x), k(w)), editDistance(y, x.slice(0, y.length), k(w))))));
            if (m > k(w)) { d = -1; break; }
            d += m;
          }
          if (d < 0) continue;
          const c = chain(p.id);
          cands.push({ id: p.id, title: p.title, score: 200 - d * 20 - Math.min(c.depth * 6, 60) - (c.archived ? 150 : 0), path: c.path });
        }
      }
      if (!cands.length && n > 2) cands.push(...toCands(await find(Math.max(2, Math.ceil(n / 2)))));
      cands.sort((a, b) => b.score - a.score);
      const top = cands.slice(0, 50);
      // page bodies only for the 50 winners (snippets)
      const pages = new Map<string, { icon: string; text: string }>((await pool.query('select id, icon, content from pages where id = any($1::text[])', [top.filter((c) => !c.rowId).map((c) => c.id)])).rows.map((r) => [r.id, { icon: r.icon, text: blocksText(r.content) }]));
      return top.map((c) => {
        const text = (c.rowId ? c.text ?? '' : pages.get(c.id)?.text ?? '').replace(/\s+/g, ' ').trim();
        const f = fold(text);
        const at = [...terms, ...words].map((t) => f.indexOf(t)).filter((i) => i >= 0);
        let from = at.length ? Math.max(0, Math.min(...at) - 50) : 0;
        if (from > 0) { const sp = text.indexOf(' ', from); if (sp >= 0 && sp < from + 20) from = sp + 1; } // start on a word
        const body = text.slice(from, from + 158).trim();
        const snippet = body ? `${from > 0 ? '…' : ''}${body}${from + 158 < text.length ? '…' : ''}` : '';
        return { id: c.id, ...(c.rowId ? { rowId: c.rowId } : {}), title: c.title, icon: (c.rowId ? c.icon : pages.get(c.id)?.icon) ?? '', path: c.path, snippet };
      });
    },

    // ───────────── databases ─────────────
    async getDatabase(id: string, v: Viewer): Promise<Database> {
      const d = (await pool.query('select d.*, p.deleted_at as page_deleted from databases d join pages p on p.id = d.page_id where d.id = $1', [id])).rows[0];
      if (!d || d.page_deleted) throw notFound(tr('Base de datos'));
      const [anc, rows, def] = await Promise.all([
        ancestry(pool, d.page_id),
        pool.query('select * from db_rows where database_id = $1 and deleted_at is null order by sort, id', [id]),
        defaultAccess(pool),
      ]);
      const level = levelOf(chainOf(anc), def, v);
      if (level === 'none') throw notFound(tr('Base de datos'));
      const fileCols = (d.columns as Column[]).filter((c) => c.type === 'files').map((c) => c.id);
      const fileIds = [...new Set(rows.rows.flatMap((r) => fileCols.flatMap((c) => (Array.isArray(r.cells[c]) ? (r.cells[c] as unknown[]).filter((x): x is string => typeof x === 'string') : []))))];
      const files: Record<string, { name: string; type: string }> = {};
      if (fileIds.length) {
        const hidden = v.isAdmin ? new Set<string>() : new Set(await hiddenIds(pool, v));
        for (const f of (await pool.query('select id, name, content_type, page_id from files where id = any($1::text[])', [fileIds])).rows) if (!f.page_id || !hidden.has(f.page_id)) files[f.id] = { name: f.name ?? tr('archivo'), type: f.content_type ?? '' };
      }
      return {
        id: d.id, pageId: d.page_id, title: d.title, columns: d.columns, views: d.views,
        rows: rows.rows.filter((r) => !r.template).map(rowOf), templates: rows.rows.filter((r) => r.template).map(rowOf), defaultTemplate: rows.rows.some((r) => r.template && r.id === d.default_template) ? d.default_template : null, readOnly: !atLeast(level, 'edit') || anc.some((a) => a.locked), version: d.version, ...(fileCols.length ? { files } : {}),
      };
    },

    /** Cell text the viewer would see for relation and formula cells (titles of related rows they can see; formula results). */
    async displayOf(db: Database, v: Viewer): Promise<NonNullable<Database['display']>> {
      const relTitles: Record<string, string> = {};
      const titleOf = (d: Database, r: Database['rows'][number]) => String(r.cells[d.columns.find((c) => c.type === 'title')?.id ?? ''] ?? '');
      const take = (d: Database) => { for (const r of d.rows) relTitles[r.id] = titleOf(d, r); };
      const targets = [...new Set(db.columns.filter((c) => c.type === 'relation' && c.relationDb).map((c) => c.relationDb!))];
      for (const t of targets) {
        if (t === db.id) { take(db); continue; }
        try { take(await store.getDatabase(t, v)); } catch { /* not visible: its titles stay hidden */ }
      }
      const formulas: Record<string, Record<string, string>> = {};
      const fcols = db.columns.filter((c) => c.type === 'formula');
      if (fcols.length) for (const r of db.rows) {
        const ctx = { columns: db.columns, cells: r.cells, relTitles: (_c: unknown, ids: string[]) => ids.map((i) => relTitles[i]).filter(Boolean), fileNames: (ids: string[]) => ids.map((i) => db.files?.[i]?.name ?? '').filter(Boolean) };
        for (const c of fcols) { const x = computeFormula(c, ctx as never); (formulas[r.id] ??= {})[c.id] = x.ok ? formulaText(x.value) : 'Error'; }
      }
      // only titles of rows actually referenced here
      const used = new Set(db.rows.flatMap((r) => db.columns.filter((c) => c.type === 'relation').flatMap((c) => (Array.isArray(r.cells[c.id]) ? (r.cells[c.id] as string[]) : []))));
      for (const k of Object.keys(relTitles)) if (!used.has(k)) delete relTitles[k];
      return { relTitles, formulas };
    },

    async listDatabases(v: Viewer): Promise<DatabaseSummary[]> {
      const hidden = new Set(await hiddenIds(pool, v));
      const r = await pool.query('select d.id, d.page_id, d.title, p.title as page_title, p.icon from databases d join pages p on p.id = d.page_id where p.deleted_at is null order by p.title, d.id');
      return r.rows.filter((x) => !hidden.has(x.page_id)).slice(0, 500).map((x) => ({ id: x.id, pageId: x.page_id, title: x.title, pageTitle: x.page_title, icon: x.icon }));
    },

    async createDatabase(pageId: string, v: Viewer): Promise<Database> {
      const email = v.email;
      await assertWritablePage(pool, pageId, v);
      const id = randomUUID();
      const columns: Column[] = [{ id: 'c_' + randomUUID().slice(0, 8), name: tr('Nombre'), type: 'title' }];
      const views: DbView[] = [{ id: 'v_' + randomUUID().slice(0, 8), name: tr('Tabla'), type: 'table' }];
      await pool.query('insert into databases (id, page_id, title, columns, views, updated_by) values ($1, $2, $3, $4, $5, $6)', [id, pageId, '', json(columns), json(views), email]);
      return store.getDatabase(id, v);
    },

    /** Independent copy of a database (same title/columns/views, rows with cells + body, new ids) that belongs to pageId. */
    async duplicateDatabase(id: string, pageId: string, v: Viewer): Promise<Database> {
      const src = await store.getDatabase(id, v); // 404 unless the viewer may see the source (🔒 included)
      await assertWritablePage(pool, pageId, v);
      const ids: Ids = new Map();
      await tx((c) => cloneData(c, [[{ type: 'database', props: { databaseId: id } }]], [src.pageId], ids, v.email, false));
      const nid = ids.get(id)!;
      await pool.query('update databases set page_id = $3 where page_id = $2 and id = any($1::text[])', [[...ids.values()], src.pageId, pageId]);
      return store.getDatabase(nid, v);
    },

    async patchDatabase(id: string, u: DatabaseUpdate, v: Viewer): Promise<Database> {
      const pageId = (await pool.query('select page_id from databases where id = $1', [id])).rows[0]?.page_id;
      if (!pageId) throw notFound(tr('Base de datos'));
      await assertWritablePage(pool, pageId, v).catch((e) => { throw e instanceof HttpError && e.status === 404 ? notFound(tr('Base de datos')) : e; });
      const email = v.email;
      let reindex = false;
      if (u.columns) {
        const old = (await pool.query('select columns from databases where id = $1', [id])).rows[0].columns as Column[];
        const hidden = new Set(await hiddenIds(pool, v));
        for (const c of u.columns) {
          if (c.type !== 'relation' || !c.relationDb || old.some((o) => o.id === c.id && o.relationDb === c.relationDb)) continue;
          const t = (await pool.query('select d.page_id from databases d join pages p on p.id = d.page_id where d.id = $1 and p.deleted_at is null', [c.relationDb])).rows[0];
          if (!t || hidden.has(t.page_id)) throw new HttpError(400, 'bad_column', tr('La base de datos relacionada de «{0}» no existe o no tienes acceso', c.name.slice(0, 60)));
        }
        const sig = (cs: Column[]) => json(cs.map(({ width: _w, ...rest }) => rest));
        reindex = (u.columns.some((c) => c.type === 'formula') || old.some((c) => c.type === 'formula')) && sig(old) !== sig(u.columns);
      }
      const r = await pool.query(
        `update databases set title = coalesce($3, title), columns = coalesce($4::jsonb, columns), views = coalesce($5::jsonb, views),
           default_template = case when $7 then $8 else default_template end,
           version = version + 1, updated_at = now(), updated_by = $6 where id = $1 and version = $2 returning id`,
        [id, u.version, u.title ?? null, u.columns ? json(u.columns) : null, u.views ? json(u.views) : null, email, u.defaultTemplate !== undefined, u.defaultTemplate ?? null],
      );
      if (!r.rows[0]) throw new HttpError(409, 'conflict', tr('La base de datos cambió mientras la editabas'), { current: await store.getDatabase(id, v) });
      if (reindex) await reindexRows(id); // formula results are part of the search text
      return store.getDatabase(id, v);
    },

    async createRow(databaseId: string, i: { cells?: Record<string, CellValue>; afterId?: string | null; templateId?: string; template?: boolean }, v: Viewer): Promise<Row> {
      const email = v.email;
      const id = await tx(async (c) => {
        const d = (await c.query('select page_id, columns from databases where id = $1', [databaseId])).rows[0];
        if (!d) throw notFound(tr('Base de datos'));
        await assertWritablePage(c, d.page_id, v);
        const t = i.templateId ? (await c.query('select icon, cells, content from db_rows where id = $1 and database_id = $2 and template and deleted_at is null', [i.templateId, databaseId])).rows[0] : null;
        if (i.templateId && !t) throw notFound(tr('Plantilla'));
        const cells = { ...t?.cells, ...(await checkCells(c, v, d.columns, i.cells ?? {})) }; // what the person chose (a board column, a day) wins
        const ids: Ids = new Map();
        if (t) await cloneData(c, [t.content], [d.page_id], ids, email, false); // each row gets its own copy of a database inside the template
        const sort = await sortAfter(c, 'db_rows', 'database_id = $1', databaseId, i.afterId);
        const nid = randomUUID();
        await c.query('insert into db_rows (id, database_id, sort, cells, updated_by, search_text, icon, content, template) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [nid, databaseId, sort, json(cells), email, fold(rowText(d.columns, cells)), t?.icon ?? '', json(remap(t?.content ?? [], ids)), !!i.template]);
        return nid;
      });
      return rowOf((await pool.query('select * from db_rows where id = $1', [id])).rows[0]);
    },

    /** Many rows at the end, all or nothing (CSV import). */
    async createRows(databaseId: string, list: Record<string, CellValue>[], v: Viewer): Promise<string[]> {
      return tx(async (c) => {
        const d = (await c.query('select page_id, columns from databases where id = $1', [databaseId])).rows[0];
        if (!d) throw notFound(tr('Base de datos'));
        await assertWritablePage(c, d.page_id, v);
        const cells: Record<string, CellValue>[] = [];
        for (const x of list) cells.push(await checkCells(c, v, d.columns, x));
        const from = await sortAfter(c, 'db_rows', 'database_id = $1', databaseId, undefined);
        const ids = cells.map(() => randomUUID());
        await c.query(
          `insert into db_rows (id, database_id, sort, cells, updated_by, search_text)
           select x.id, $1, $2::float8 + x.n - 1, x.cells, $3, x.s from unnest($4::text[], $5::jsonb[], $6::text[]) with ordinality as x(id, cells, s, n)`,
          [databaseId, from, v.email, ids, cells.map(json), cells.map((x) => fold(rowText(d.columns, x)))],
        );
        return ids;
      });
    },
    async deleteRows(databaseId: string, ids: string[], v: Viewer): Promise<void> {
      const d = (await pool.query('select page_id from databases where id = $1', [databaseId])).rows[0];
      if (!d) throw notFound(tr('Base de datos'));
      await assertWritablePage(pool, d.page_id, v);
      await pool.query('update db_rows set deleted_at = now() where database_id = $1 and id = any($2::text[]) and deleted_at is null', [databaseId, ids]);
    },

    async rowPage(rowId: string, v: Viewer): Promise<string> {
      const r = (await pool.query('select d.page_id from db_rows r join databases d on d.id = r.database_id where r.id = $1 and r.deleted_at is null', [rowId])).rows[0];
      if (!r) throw notFound(tr('Fila'));
      await assertWritablePage(pool, r.page_id, v);
      return r.page_id;
    },

    async patchRow(id: string, u: RowUpdate, v: Viewer): Promise<Row> {
      const email = v.email;
      await store.rowPage(id, v);
      let cells: Record<string, CellValue> = {};
      if (u.cells) {
        const cur = (await pool.query('select r.cells, d.columns from db_rows r join databases d on d.id = r.database_id where r.id = $1', [id])).rows[0];
        if (cur) cells = await checkCells(pool, v, cur.columns, u.cells, cur.cells);
      }
      const r = await pool.query(
        `update db_rows set cells = cells || $3::jsonb, icon = coalesce($4, icon), content = coalesce($5::jsonb, content),
           version = version + 1, updated_at = now(), updated_by = $6
         where id = $1 and version = $2 and deleted_at is null returning *`,
        [id, u.version, json(cells), u.icon ?? null, u.content ? json(u.content) : null, email],
      );
      if (!r.rows[0]) {
        const cur = (await pool.query('select * from db_rows where id = $1 and deleted_at is null', [id])).rows[0];
        throw cur ? new HttpError(409, 'conflict', tr('La fila cambió mientras la editabas'), { current: rowOf(cur) }) : notFound(tr('Fila'));
      }
      if (u.cells) { // keep the search index in step with the merged cells
        const cols = (await pool.query('select columns from databases where id = $1', [r.rows[0].database_id])).rows[0]?.columns ?? [];
        await pool.query('update db_rows set search_text = $2 where id = $1', [id, fold(rowText(cols, r.rows[0].cells))]);
      }
      return rowOf(r.rows[0]);
    },

    async moveRow(id: string, afterId: string | null, v: Viewer): Promise<void> {
      await store.rowPage(id, v);
      await tx(async (c) => {
        const dbId = (await c.query('select database_id from db_rows where id = $1', [id])).rows[0].database_id;
        const sort = await sortAfter(c, 'db_rows', 'database_id = $1', dbId, afterId, id);
        await c.query('update db_rows set sort = $2 where id = $1', [id, sort]);
      });
    },

    async deleteRow(id: string, v: Viewer): Promise<void> {
      await store.rowPage(id, v);
      await pool.query('update db_rows set deleted_at = now() where id = $1', [id]);
      await pool.query('update databases set default_template = null where default_template = $1', [id]);
    },

    /** Undo deleteRow (same permission rules: the viewer must be able to edit the database's page). */
    async restoreRow(id: string, v: Viewer): Promise<void> {
      const r = (await pool.query('select d.page_id from db_rows r join databases d on d.id = r.database_id where r.id = $1 and r.deleted_at is not null', [id])).rows[0];
      if (!r) throw notFound(tr('Fila'));
      await assertWritablePage(pool, r.page_id, v);
      await pool.query('update db_rows set deleted_at = null where id = $1', [id]);
    },

    // ───────────── synced blocks (they follow the access of the page where they were made) ─────────────
    async getSynced(id: string, v: Viewer): Promise<SyncedBlock> {
      const s = (await pool.query('select * from synced_blocks where id = $1', [id])).rows[0];
      if (!s) throw notFound(tr('Bloque sincronizado'));
      const { a, level } = await pageLevel(pool, s.page_id, v).catch(() => { throw notFound(tr('Bloque sincronizado')); });
      const used = await pool.query(`select id, title, icon from pages where deleted_at is null and content::text like $1 and id <> all($2::text[]) order by title limit 50`, [`%"${id.replace(/[\\%_]/g, '\\$&')}"%`, await hiddenIds(pool, v)]);
      return { id, pageId: s.page_id, content: fixCodeStyles(s.content), readOnly: !atLeast(level, 'edit') || a.some((x) => x.locked), pages: used.rows, version: s.version, updatedAt: iso(s.updated_at), updatedBy: s.updated_by };
    },
    async createSynced(pageId: string, content: Block[], v: Viewer): Promise<SyncedBlock> {
      await assertWritablePage(pool, pageId, v);
      assertSyncable(content);
      const id = randomUUID();
      await pool.query('insert into synced_blocks (id, page_id, content, updated_by) values ($1, $2, $3, $4)', [id, pageId, json(fixCodeStyles(content)), v.email]);
      return store.getSynced(id, v);
    },
    async patchSynced(id: string, u: { version: number; content: Block[] }, v: Viewer): Promise<SyncedBlock> {
      assertSyncable(u.content);
      const ok = await tx(async (c) => {
        const cur = (await c.query('select * from synced_blocks where id = $1 for update', [id])).rows[0];
        if (!cur) throw notFound(tr('Bloque sincronizado'));
        await assertWritablePage(c, cur.page_id, v);
        if (cur.version !== u.version) return false;
        // earlier states are kept like a page's (one per 10 minutes), under the key `synced:<id>`
        await c.query(`insert into page_versions (page_id, version, title, icon, props, content, "at", "by") select $1, $2, '', '', '{}', $3, $4, $5
          where not exists (select 1 from page_versions where page_id = $1 and saved_at > now() - make_interval(secs => $6::float8))`, [`synced:${id}`, cur.version, json(cur.content), cur.updated_at, cur.updated_by, windowMs() / 1000]);
        await c.query('update synced_blocks set content = $2, version = version + 1, updated_at = now(), updated_by = $3 where id = $1', [id, json(fixCodeStyles(u.content)), v.email]);
        const p = (await c.query('select * from pages where id = $1', [cur.page_id])).rows[0];
        await c.query('update pages set search_text = $2 where id = $1', [p.id, await pageSearch(c, p.id, p.title, p.content, p.props)]);
        return true;
      });
      if (!ok) throw new HttpError(409, 'conflict', tr('El bloque cambió mientras lo editabas'), { current: await store.getSynced(id, v) });
      return store.getSynced(id, v);
    },

    // ───────────── comments ─────────────
    async addFeedback(i: { kind: 'page' | 'connector'; pageId?: string; tool?: string; text: string }, v: Viewer): Promise<void> {
      if (i.pageId) await pageLevel(pool, i.pageId, v);
      const n = (await pool.query(`select count(*)::int as n from feedback where "by" = $1 and "at" > now() - interval '1 hour'`, [v.email])).rows[0].n;
      if (n >= FEEDBACK_PER_HOUR) throw new HttpError(429, 'rate_limited', tr('Máximo {0} comentarios por hora', FEEDBACK_PER_HOUR));
      await pool.query('insert into feedback (kind, page_id, tool, text, "by") values ($1, $2, $3, $4, $5)', [i.kind, i.pageId ?? null, i.tool ?? null, i.text, v.email]);
    },
    /** A search that found nothing. Counted per text, without who searched. */
    async logEmptySearch(q: string): Promise<void> {
      const text = fold(q).replace(/\s+/g, ' ').trim().slice(0, 200);
      if (text) await pool.query(`insert into feedback (kind, text) values ('search', $1) on conflict (text) where kind = 'search' and resolved_at is null do update set times = feedback.times + 1, "at" = now()`, [text]);
    },
    /** With a page: its comments, for whoever can edit it. Without: everything, for admins (checked by the route). */
    async listFeedback(pageId: string | null, v: Viewer): Promise<Feedback[]> {
      if (pageId && !atLeast((await pageLevel(pool, pageId, v)).level, 'edit')) throw noEdit();
      const r = await pool.query(`select f.*, p.title as page_title from feedback f left join pages p on p.id = f.page_id where ($1::text is null or f.page_id = $1) order by (f.resolved_at is not null), f."at" desc limit 300`, [pageId]);
      return r.rows.map((x) => ({ id: Number(x.id), kind: x.kind, page: x.page_id ? { id: x.page_id, title: x.page_title } : null, tool: x.tool, text: x.text, by: x.by, times: x.times, at: iso(x.at), resolved: x.resolved_at ? { at: iso(x.resolved_at), by: x.resolved_by } : null }));
    },
    async resolveFeedback(id: number, resolved: boolean, v: Viewer): Promise<void> {
      const f = (await pool.query('select kind, page_id, text from feedback where id = $1', [id])).rows[0];
      if (!f) throw notFound(tr('Comentario'));
      if (!v.isAdmin && (!f.page_id || !atLeast((await pageLevel(pool, f.page_id, v)).level, 'edit'))) throw noEdit();
      // reopening a search that is already counted again: keep the open one
      if (!resolved && f.kind === 'search' && (await pool.query(`select 1 from feedback where kind = 'search' and text = $1 and resolved_at is null and id <> $2`, [f.text, id])).rowCount) return;
      await pool.query('update feedback set resolved_at = case when $2 then now() end, resolved_by = case when $2 then $3 end where id = $1', [id, resolved, v.email]);
    },

    // ───────────── access ─────────────
    defaultAccess: () => defaultAccess(),
    async getAccess(id: string, v: Viewer, db: Db = pool): Promise<PageAccess> {
      const { a, level, def } = await pageLevel(db, id, v);
      const canShare = v.isAdmin || (level === 'full' && !a.some((x) => x.locked));
      const up = a.slice(1).find((x) => x.access);
      const log = canShare
        ? (await db.query('select "at", "by", before, after from access_log where page_id = $1 order by id desc limit 20', [id])).rows.map((x) => ({ at: iso(x.at), by: x.by, before: x.before, after: x.after }))
        : [];
      return { own: a[0].access, effective: effective(chainOf(a), def), inheritedFrom: !a[0].access && up ? { id: up.id, title: up.title } : null, level, canShare, log };
    },
    /** access null = inherit again. Needs canShare; a non-admin must keep Full access (no locking yourself out). Logged. */
    async setAccess(id: string, access: Access | null, v: Viewer): Promise<PageAccess> {
      await tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340002)'); // same lock as moves: the chain cannot change under us
        const cur = await store.getAccess(id, v, c);
        if (!cur.canShare) throw new HttpError(403, 'forbidden', tr('Necesitas acceso completo para cambiar quién ve esta página'));
        if (access) await assertGroups(c, access);
        const def = await defaultAccess(c);
        const parentEff = effective(chainOf((await ancestry(c, id)).slice(1)), def);
        if (!v.isAdmin && levelIn(access ?? parentEff, v) !== 'full') throw new HttpError(400, 'self_lockout', tr('No puedes quitarte tu propio acceso completo'));
        await c.query('update pages set access = $2 where id = $1', [id, access ? json(access) : null]);
        await c.query('insert into access_log ("by", page_id, before, after) values ($1, $2, $3, $4)', [v.email, id, cur.own ? json(cur.own) : null, access ? json(access) : null]);
      });
      return store.getAccess(id, v);
    },
    async setDefaultAccess(access: Access, v: Viewer): Promise<Access> {
      await tx(async (c) => {
        await assertGroups(c, access);
        const before = await defaultAccess(c);
        await c.query(`insert into app_meta (key, value) values ('default_access', $1) on conflict (key) do update set value = $1`, [json(access)]);
        await c.query('insert into access_log ("by", page_id, before, after) values ($1, $2, $3, $4)', [v.email, '*', json(before), json(access)]);
      });
      return defaultAccess();
    },

    // ───────────── settings ─────────────
    settings: () => settings(),
    async setSettings(u: { homePageId?: string | null; archivePageId?: string | null; labels?: Record<string, string> }, v: Viewer): Promise<Settings> {
      for (const id of [u.homePageId, u.archivePageId]) if (id) await pageLevel(pool, id, v);
      return tx(async (c) => {
        await c.query('select pg_advisory_xact_lock(7340003)'); // two admins at once must not undo each other
        const cur = await settings(c);
        const next: Settings = {
          homePageId: u.homePageId !== undefined ? u.homePageId : cur.homePageId,
          archivePageId: u.archivePageId !== undefined ? u.archivePageId : cur.archivePageId,
          labels: Object.fromEntries(Object.entries({ ...cur.labels, ...u.labels }).filter(([, x]) => x)),
        };
        await c.query(`insert into app_meta (key, value) values ('settings', $1) on conflict (key) do update set value = $1`, [json(next)]);
        return next;
      });
    },

    // ───────────── groups ─────────────
    async groupsOf(email: string): Promise<string[]> {
      return (await pool.query('select group_id from group_members where email = $1', [email])).rows.map((x) => x.group_id);
    },
    async listGroups(): Promise<Omit<Group, 'fixed'>[]> {
      const r = await pool.query(`select g.id, g.name, coalesce(array_agg(m.email order by m.email) filter (where m.email is not null), '{}') as members
        from groups g left join group_members m on m.group_id = g.id group by g.id order by g.name`);
      return r.rows.map((x) => ({ id: x.id, name: x.name, members: x.members }));
    },
    async createGroup(name: string, by: string): Promise<string> {
      const id = 'g_' + randomUUID().slice(0, 8);
      try { await pool.query('insert into groups (id, name, created_by) values ($1, $2, $3)', [id, name, by]); }
      catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'conflict', tr('Ya existe un grupo con ese nombre')); throw e; }
      return id;
    },
    async patchGroup(id: string, u: { name?: string; members?: string[] }, by: string): Promise<void> {
      await tx(async (c) => {
        if (!(await c.query('select 1 from groups where id = $1 for update', [id])).rowCount) throw notFound(tr('Grupo'));
        if (u.name !== undefined) {
          try { await c.query('update groups set name = $2 where id = $1', [id, u.name]); }
          catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'conflict', tr('Ya existe un grupo con ese nombre')); throw e; }
        }
        if (u.members) {
          await c.query('delete from group_members where group_id = $1 and email <> all($2::text[])', [id, u.members]);
          await c.query('insert into group_members (group_id, email, added_by) select $1, unnest($2::text[]), $3 on conflict do nothing', [id, u.members, by]);
        }
      });
    },
    /** Also removes the group's grants everywhere, so a future group never inherits them. */
    async deleteGroup(id: string): Promise<void> {
      if (id === 'editores') throw new HttpError(409, 'fixed_group', tr('Este grupo no se puede borrar'));
      await tx(async (c) => {
        if (!(await c.query('delete from groups where id = $1', [id])).rowCount) throw notFound(tr('Grupo'));
        const strip = `(select coalesce(jsonb_agg(g), '[]'::jsonb) from jsonb_array_elements(%s->'grants') g where not (g->>'type' = 'group' and g->>'id' = $1))`;
        await c.query(`update pages set access = jsonb_set(access, '{grants}', ${strip.replace('%s', 'access')}) where access is not null and access->'grants' @> $2::jsonb`, [id, json([{ type: 'group', id }])]);
        const def = await defaultAccess(c);
        if (def.grants.some((g) => g.type === 'group' && g.id === id))
          await c.query(`insert into app_meta (key, value) values ('default_access', $1) on conflict (key) do update set value = $1`, [json({ ...def, grants: def.grants.filter((g) => !(g.type === 'group' && g.id === id)) })]);
      });
    },

    // ───────────── members (admins; 'editor' = member of the Editores group) ─────────────
    async memberRole(email: string): Promise<'editor' | 'admin' | null> {
      if ((await pool.query(`select 1 from members where email = $1 and role = 'admin'`, [email])).rowCount) return 'admin';
      return (await pool.query(`select 1 from group_members where group_id = 'editores' and email = $1`, [email])).rowCount ? 'editor' : null;
    },
    async listMembers(): Promise<{ email: string; role: 'editor' | 'admin'; addedBy: string | null; addedAt: string }[]> {
      const r = await pool.query(`select email, 'admin' as role, added_by, added_at from members where role = 'admin'
        union all select email, 'editor', added_by, added_at from group_members where group_id = 'editores' and email not in (select email from members where role = 'admin')
        order by email`);
      return r.rows.map((x) => ({ email: x.email, role: x.role, addedBy: x.added_by, addedAt: iso(x.added_at) }));
    },
    async setMember(email: string, role: 'editor' | 'admin', by: string): Promise<void> {
      await tx(async (c) => {
        if (role === 'admin') await c.query(`insert into members (email, role, added_by) values ($1, 'admin', $2) on conflict (email) do update set role = 'admin'`, [email, by]);
        else {
          await c.query('delete from members where email = $1', [email]);
          await c.query(`insert into group_members (group_id, email, added_by) values ('editores', $1, $2) on conflict do nothing`, [email, by]);
        }
      });
    },
    async deleteMember(email: string): Promise<void> {
      await pool.query('delete from members where email = $1', [email]);
      await pool.query(`delete from group_members where group_id = 'editores' and email = $1`, [email]);
    },

    // ───────────── files ─────────────
    async insertUpload(contentType: string, data: Buffer, pageId: string | null, v: Viewer, name: string | null = null): Promise<string> {
      if (pageId) await assertWritablePage(pool, pageId, v);
      else if (!v.canEdit) throw noEdit();
      const id = randomUUID();
      await pool.query(`insert into files (id, source, content_type, data, page_id, name) values ($1, 'upload', $2, $3, $4, $5)`, [id, contentType, data, pageId, name]);
      return id;
    },
    async getFile(id: string, v: Viewer): Promise<{ source: 'affine' | 'upload'; contentType: string | null; data: Buffer | null; name: string | null } | null> {
      const r = (await pool.query('select source, content_type, data, page_id, name from files where id = $1', [id])).rows[0];
      // files of a page the viewer cannot see do not exist for them (null page_id: as before)
      if (r?.page_id) { const a = await ancestry(pool, r.page_id); if (a.length && levelOf(chainOf(a), await defaultAccess(pool), v) === 'none') return null; }
      return r ? { source: r.source, contentType: r.content_type, data: r.data, name: r.name } : null;
    },
  };
  return store;
}

/** A synced block cannot hold another one (they could contain each other) nor a database of its own. */
function assertSyncable(content: Block[]): void {
  if (idsIn(content, 'synced', 'syncId').size || idsIn(content, 'database', 'databaseId').size) throw new HttpError(400, 'bad_block', tr('Un bloque sincronizado no puede contener otro bloque sincronizado ni una base de datos'));
}

export type Store = ReturnType<typeof createStore>;

function rowOf(r: any): Row {
  return { id: r.id, databaseId: r.database_id, cells: r.cells, icon: r.icon, content: r.content, version: r.version, updatedAt: iso(r.updated_at), updatedBy: r.updated_by };
}
