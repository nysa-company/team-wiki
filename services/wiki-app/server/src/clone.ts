import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

/** Copies of pages, databases and rows. `ids` maps every copied id to its new one; whatever is not copied keeps pointing at the original. */
export type Ids = Map<string, string>;
type Json = unknown;

/** Every string that is a copied id (or `file:<id>`) becomes the new one: mentions, database blocks, relation and file cells, images… */
export function remap<T>(v: T, ids: Ids): T {
  if (typeof v === 'string') return (ids.get(v) ?? (v.startsWith('file:') && ids.has(v.slice(5)) ? `file:${ids.get(v.slice(5))}` : v)) as T;
  if (Array.isArray(v)) return v.map((x) => remap(x, ids)) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x, ids)])) as T;
  return v;
}

/** Ids in `prop` of the blocks of one type, at any depth. */
export function idsIn(blocks: Json, type: string, prop: string, out = new Set<string>()): Set<string> {
  if (Array.isArray(blocks)) for (const b of blocks as any[]) {
    if (b?.type === type && typeof b.props?.[prop] === 'string' && b.props[prop]) out.add(b.props[prop]);
    idsIn(b?.children, type, prop, out);
  }
  return out;
}

const strings = (v: Json, out: Set<string>): void => {
  if (typeof v === 'string') out.add(v.startsWith('file:') ? v.slice(5) : v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
};

/** Copies the databases that `contents` show and that live on one of `pages`, also the ones inside their rows. A copied page's databases go to its copy.
 *  With `files`, the files of those pages that the copies use are copied too, so they do not depend on who can see the original. */
export async function cloneData(c: PoolClient, contents: Json[], pages: string[], ids: Ids, by: string, files: boolean): Promise<void> {
  const dbs: any[] = [], rows: any[] = [];
  let todo = contents;
  while (todo.length) {
    const found = new Set<string>();
    for (const x of todo) idsIn(x, 'database', 'databaseId', found);
    const fresh = [...found].filter((id) => !ids.has(id));
    if (!fresh.length) break;
    const d = (await c.query('select * from databases where id = any($1::text[]) and page_id = any($2::text[])', [fresh, pages])).rows;
    const r = (await c.query('select * from db_rows where database_id = any($1::text[]) and deleted_at is null', [d.map((x) => x.id)])).rows;
    for (const x of [...d, ...r]) ids.set(x.id, randomUUID());
    dbs.push(...d); rows.push(...r);
    todo = d.length ? r.map((x) => x.content) : [];
  }
  if (files) {
    const used = new Set<string>();
    strings([contents, rows.map((r) => [r.cells, r.content])], used);
    for (const f of (await c.query('select id, page_id from files where page_id = any($1::text[]) and id = any($2::text[])', [pages, [...used]])).rows) {
      ids.set(f.id, randomUUID());
      await c.query('insert into files (id, source, content_type, data, page_id, name) select $2, source, content_type, data, $3, name from files where id = $1', [f.id, ids.get(f.id), ids.get(f.page_id) ?? f.page_id]);
    }
  }
  for (const d of dbs) await c.query(
    'insert into databases (id, page_id, title, columns, views, default_template, updated_by) values ($1, $2, $3, $4, $5, $6, $7)',
    [ids.get(d.id), ids.get(d.page_id) ?? d.page_id, d.title, JSON.stringify(remap(d.columns, ids)), JSON.stringify(d.views), remap(d.default_template, ids), by],
  );
  for (let i = 0; i < rows.length; i += 200) {
    const b = rows.slice(i, i + 200);
    await c.query(
      `insert into db_rows (id, database_id, sort, cells, icon, content, template, search_text, updated_by)
       select x->>'id', x->>'database_id', (x->>'sort')::float8, x->'cells', x->>'icon', x->'content', (x->>'template')::boolean, x->>'search_text', $2 from jsonb_array_elements($1::jsonb) x`,
      [JSON.stringify(b.map((r) => ({ id: ids.get(r.id), database_id: ids.get(r.database_id), sort: r.sort, cells: remap(r.cells, ids), icon: r.icon, content: remap(r.content, ids), template: r.template, search_text: r.search_text }))), by],
    );
  }
}
