import { readFileSync } from 'node:fs';
import type { Pool, PoolClient } from 'pg';
import type { Settings } from '../../../shared/contract.ts';
import type { Lang } from '../../../shared/i18n.ts';
import { fold, rowText, searchTextOf } from '../text.ts';

const SQL = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

/** Idempotent. Safe to run on every start, also from several instances at once (advisory lock). */
export async function migrate(pool: Pool, lang: Lang = 'es'): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(7340001)');
    await c.query(SQL);
    await seedSettings(c, lang);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  await reindexSearch(pool);
  await backfillRowSearch(pool);
  // Optional: trigram index for search. Without it, ILIKE still works (sequential scan).
  try {
    await pool.query('create extension if not exists pg_trgm');
    await pool.query('create index if not exists pages_search_trgm on pages using gin (search_text gin_trgm_ops)');
    await pool.query('create index if not exists db_rows_search_trgm on db_rows using gin (search_text gin_trgm_ops)');
  } catch {
    /* extension not available or no permission: fine */
  }
}

/** Once. Home and archive used to be found by their title; from now on they are settings. A new wiki gets the editors group in its language. */
async function seedSettings(c: PoolClient, lang: Lang): Promise<void> {
  if ((await c.query("select 1 from app_meta where key = 'settings'")).rowCount) return;
  const one = async (where: string) => (await c.query(`select id from pages where deleted_at is null and ${where} order by (parent_id is null) desc, sort, id limit 1`)).rows[0]?.id ?? null;
  const settings: Settings = { homePageId: await one("title = 'Portada de la wiki'"), archivePageId: await one("parent_id is null and title ~ '^\\s*99\\y'"), labels: {} };
  await c.query("insert into app_meta (key, value) values ('settings', $1)", [JSON.stringify(settings)]);
  if (lang === 'en' && !(await c.query('select 1 from pages limit 1')).rowCount) await c.query("update groups set name = 'Editors' where id = 'editores' and name = 'Editores'");
}

/** Rows written before db_rows.search_text existed (null) get it now; '' means "no text". Idempotent, batched, safe from several instances. */
async function backfillRowSearch(pool: Pool): Promise<void> {
  for (;;) {
    const r = await pool.query('select r.id, r.cells, d.columns from db_rows r join databases d on d.id = r.database_id where r.search_text is null limit 500');
    if (!r.rows.length) return;
    await pool.query('update db_rows t set search_text = v.s from (select unnest($1::text[]) id, unnest($2::text[]) s) v where t.id = v.id', [r.rows.map((x) => x.id), r.rows.map((x) => fold(rowText(x.columns, x.cells)))]);
  }
}

/** Bump when the stored search text format changes (v2: ñ kept apart from n, page properties included). Runs once, then the marker stops it. */
const SEARCH_VERSION = '2';
export async function reindexSearch(pool: Pool): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('select pg_advisory_lock(7340002)'); // one instance at a time; the other one then sees the marker
    const done = (await c.query("select value from app_meta where key = 'search_version'")).rows[0]?.value === SEARCH_VERSION;
    if (done) return;
    await c.query('update db_rows set search_text = null'); // backfillRowSearch refills these
    for (let last = ''; ; ) {
      const r = await c.query(`select id, title, props, content || coalesce((select jsonb_agg(b) from synced_blocks s, jsonb_array_elements(s.content) b where s.page_id = p.id and p.content::text like '%"' || s.id || '"%'), '[]') as content from pages p where id > $1 order by id limit 200`, [last]);
      if (!r.rows.length) break;
      last = r.rows[r.rows.length - 1].id;
      await c.query('update pages t set search_text = v.s from (select unnest($1::text[]) id, unnest($2::text[]) s) v where t.id = v.id', [r.rows.map((x) => x.id), r.rows.map((x) => searchTextOf(x.title, x.content, x.props))]);
    }
    await c.query("insert into app_meta (key, value) values ('search_version', $1) on conflict (key) do update set value = excluded.value", [SEARCH_VERSION]);
  } finally {
    await c.query('select pg_advisory_unlock(7340002)').catch(() => {});
    c.release();
  }
}
