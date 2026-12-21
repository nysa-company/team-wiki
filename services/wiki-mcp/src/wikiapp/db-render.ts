// Databases as text: the read-only markdown section shown by leer_pagina and the row/cell shaping of leer_base.
// Local types on purpose (this service deploys on its own); shapes follow services/wiki-app/shared/contract.ts.
import { COLUMN_TYPES } from './databases.ts';

// app type → the Spanish name the write tools take (crear_base, editar_base)
const TIPO: Record<string, string> = Object.fromEntries(Object.entries(COLUMN_TYPES).map(([es, app]) => [app, es]));
export interface DbColumn { id: string; name: string; type: string; options?: { id: string; value: string }[] }
export interface DbRow { id: string; cells: Record<string, unknown> }
export interface Db {
  id: string; pageId?: string; title: string; columns: DbColumn[]; rows: DbRow[];
  files?: Record<string, { name: string }>;
  /** from GET /api/databases/:id?display=1 */
  display?: { relTitles: Record<string, string>; formulas: Record<string, Record<string, string>> };
}

/** Cells as people see them: relation ids → titles of the rows the viewer can see, file ids → names, formulas → their result. */
export function withDisplay(db: Db): Db {
  const d = db.display, ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return { ...db, rows: db.rows.map((r) => {
    const cells = { ...r.cells };
    for (const c of db.columns) {
      if (c.type === 'relation') cells[c.id] = ids(cells[c.id]).map((i) => d?.relTitles[i]).filter(Boolean);
      else if (c.type === 'files') cells[c.id] = ids(cells[c.id]).map((i) => db.files?.[i]?.name ?? 'archivo');
      else if (c.type === 'formula') cells[c.id] = d?.formulas[r.id]?.[c.id] ?? '';
    }
    return { ...r, cells };
  }) };
}

export const DB_PREVIEW_ROWS = 50;

/** One cell as plain text, by column type. */
export function cellText(col: DbColumn, v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  const opt = (id: unknown) => col.options?.find((o) => o.id === id)?.value ?? String(id);
  switch (col.type) {
    case 'select': return opt(v);
    case 'multiSelect': return Array.isArray(v) ? v.map(opt).join(', ') : opt(v);
    case 'checkbox': return v ? '✓' : '✗';
    case 'title': case 'text': case 'url': case 'person': case 'date': case 'number': case 'email': case 'phone': case 'formula': return String(v);
    case 'relation': case 'files': return Array.isArray(v) ? v.join(', ') : String(v);
    default: return typeof v === 'object' ? JSON.stringify(v) : String(v); // unknown future types
  }
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');

/** The marker line of a database section. dbSectionId() reads it back. */
export const dbHeader = (db: Db) => `Base de datos «${db.title.replace(/[«»\n]/g, ' ').trim()}» (id ${db.id}, ${db.rows.length} ${db.rows.length === 1 ? 'fila' : 'filas'})`;
export const DB_HEADER_RE = /^Base de datos «.*» \(id ([^\s,)]+), \d+ filas?\)$/;
export const DB_TRAILER_RE = /^… y \d+ filas? más \(usa leer_base\)$/;

/** Read-only section: header line, table of the first rows, trailer when truncated. */
export function renderDatabaseSection(db: Db): string {
  const cols = db.columns;
  const lines = [dbHeader(db), `| ${cols.map((c) => oneLine(c.name) || ' ').join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`];
  for (const r of db.rows.slice(0, DB_PREVIEW_ROWS)) lines.push(`| ${cols.map((c) => oneLine(cellText(c, r.cells?.[c.id]))).join(' | ')} |`);
  const more = db.rows.length - DB_PREVIEW_ROWS;
  if (more > 0) lines.push(`… y ${more} ${more === 1 ? 'fila' : 'filas'} más (usa leer_base)`);
  return lines.join('\n');
}

export interface BaseView {
  id: string; title: string; pageId?: string;
  columns: { nombre: string; tipo: string; opciones?: string[] }[];
  filas: { id: string; celdas: Record<string, unknown> }[];
  total: number; siguiente?: number;
}

// accents fold, ñ stays distinct from n (same rule as the wiki's search)
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/n\u0303/g, '\u00f1').replace(/\p{M}/gu, '');

/** Rows with cells keyed by column NAME (duplicates get " (2)"), plain-text `filtro` across cells, offset paging. */
export function viewBase(db: Db, o: { filtro?: string; limite?: number; desde?: number }): BaseView {
  const limit = Math.min(Math.max(o.limite ?? 100, 1), 500), from = Math.max(o.desde ?? 0, 0);
  const seen = new Map<string, number>();
  const names = db.columns.map((c) => {
    const n = seen.get(c.name) ?? 0;
    seen.set(c.name, n + 1);
    return n ? `${c.name} (${n + 1})` : c.name;
  });
  const needle = o.filtro ? fold(o.filtro) : '';
  const all = needle ? db.rows.filter((r) => db.columns.some((c) => fold(cellText(c, r.cells?.[c.id])).includes(needle))) : db.rows;
  const page = all.slice(from, from + limit);
  const value = (c: DbColumn, v: unknown): unknown => {
    if (v === undefined || v === null || v === '') return null;
    if (c.type === 'multiSelect') return Array.isArray(v) ? v.map((x) => cellText({ ...c, type: 'select' }, x)) : [cellText({ ...c, type: 'select' }, v)];
    if (c.type === 'select') return cellText(c, v);
    return v;
  };
  return {
    id: db.id, title: db.title, pageId: db.pageId,
    columns: db.columns.map((c, i) => ({ nombre: names[i], tipo: TIPO[c.type] ?? c.type, ...(c.options?.length ? { opciones: c.options.map((x) => x.value) } : {}) })),
    filas: page.map((r) => ({ id: r.id, celdas: Object.fromEntries(db.columns.map((c, i) => [names[i], value(c, r.cells?.[c.id])])) })),
    total: all.length,
    ...(from + limit < all.length ? { siguiente: from + limit } : {}),
  };
}
