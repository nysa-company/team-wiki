import type { CellValue, Color, Column, ColumnType, Database, DbView, Row, SelectOption } from '../../shared/contract.ts';
import { computeFormula, formulaText, type FCol, type FVal } from '../../shared/formula.ts';
import { norm } from './store';
import { lang, tr } from '../../shared/i18n.ts';

/** What the cells of a database need to know beyond their own value: titles of related rows, names of attached files. */
export interface DbEnv {
  titles: Map<string, string>; // related row id → title
  rowPage: Map<string, string>; // related row id → page that holds its database
  files: Record<string, { name: string; type: string }>;
}
export const emptyEnv: DbEnv = { titles: new Map(), rowPage: new Map(), files: {} };
export const IMG = /^image\/(png|jpeg|gif|webp|avif)$/;
const idsOf = (v: CellValue | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export const relTitles = (env: DbEnv, v: CellValue | undefined) => idsOf(v).map((i) => env.titles.get(i)).filter((x): x is string => !!x);
export const fileNames = (env: DbEnv, v: CellValue | undefined) => idsOf(v).map((i) => env.files[i]?.name).filter((x): x is string => !!x);
export function formulaValue(db: Database, env: DbEnv, row: Row, c: Column) {
  return computeFormula(c as FCol, { columns: db.columns as FCol[], cells: row.cells, relTitles: (_c, ids) => ids.map((i) => env.titles.get(i)).filter((x): x is string => !!x) });
}
export const formulaCellText = (db: Database, env: DbEnv, row: Row, c: Column) => { const r = formulaValue(db, env, row, c); return r.ok ? formulaText(r.value) : ''; };
export const formulaSortValue = (db: Database, env: DbEnv, row: Row, c: Column): FVal => { const r = formulaValue(db, env, row, c); return r.ok ? r.value : null; };

export const TYPE_ICON: Record<ColumnType, string> = { title: 'Aa', text: '≡', number: '#', select: '◉', multiSelect: '☷', date: '▤', checkbox: '☑', url: '↗', person: '☺', email: '@', phone: '✆', files: '📎', relation: '↔', formula: 'ƒ' };
export const TYPE_LABEL: Record<ColumnType, string> = { title: tr('Título'), text: tr('Texto'), number: tr('Número'), select: tr('Selección'), multiSelect: tr('Selección múltiple'), date: tr('Fecha'), checkbox: tr('Casilla'), url: 'URL', person: tr('Persona'), email: tr('Correo'), phone: tr('Teléfono'), files: tr('Archivos'), relation: tr('Relación'), formula: tr('Fórmula') };
export const NEW_TYPES: ColumnType[] = ['text', 'number', 'select', 'multiSelect', 'date', 'checkbox', 'url', 'person', 'email', 'phone', 'files', 'relation', 'formula'];
export const OPTION_COLORS: Color[] = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];
export const isStatusCol = (c: Column) => c.type === 'select' && /estado|status/i.test(c.name);

export const isEmpty = (v: CellValue | undefined) => v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && v.length === 0);
export const optOf = (c: Column, id: unknown): SelectOption | undefined => c.options?.find((o) => o.id === id);
export const nextColor = (c: Column): Color => OPTION_COLORS[(c.options?.length ?? 0) % OPTION_COLORS.length];
export const formatDate = (v: unknown) => { if (typeof v !== 'string' || !v) return ''; const d = new Date(`${v}T12:00:00`); return isNaN(+d) ? v : lang() !== 'es' ? d.toLocaleDateString(lang(), { day: 'numeric', month: 'short', year: 'numeric' }) : d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, '').toLowerCase(); };

/** Text used by the filter/sort for a cell (formula/relation/files need the row and the env). */
export function textOf(c: Column, v: CellValue | undefined, x?: { db: Database; env: DbEnv; row: Row }): string {
  if (c.type === 'formula') return x ? formulaCellText(x.db, x.env, x.row, c) : '';
  if (c.type === 'relation') return x ? relTitles(x.env, v).join(' ') : '';
  if (c.type === 'files') return x ? fileNames(x.env, v).join(' ') : '';
  if (v === undefined || v === null) return '';
  if (c.type === 'select') return optOf(c, v)?.value ?? '';
  if (c.type === 'multiSelect') return Array.isArray(v) ? v.map((i) => optOf(c, i)?.value ?? '').join(' ') : '';
  if (c.type === 'checkbox') return v ? 'true' : 'false';
  return String(v);
}

/** `keep`: rows created in this session stay visible even if they don't match the filter yet (like Notion) */
export function applyView(db: Database, view: DbView, keep?: Set<string>, env: DbEnv = emptyEnv): Row[] {
  const txt = (c: Column, r: Row) => textOf(c, r.cells[c.id], { db, env, row: r });
  const empty = (c: Column, r: Row) => (c.type === 'formula' ? !txt(c, r) : c.type === 'relation' ? !relTitles(env, r.cells[c.id]).length : isEmpty(r.cells[c.id]));
  const col = (id: string) => db.columns.find((c) => c.id === id);
  let rows = db.rows;
  for (const f of view.filter ?? []) {
    const c = col(f.columnId); if (!c) continue;
    const val = norm(f.value ?? '');
    rows = rows.filter((r) => {
      if (keep?.has(r.id)) return true;
      const v = r.cells[c.id];
      if (f.op === 'isEmpty') return empty(c, r);
      if (f.op === 'isNotEmpty') return !empty(c, r);
      if (!val && c.type !== 'checkbox') return true; // no value picked yet: the rule doesn't filter
      if (f.op === 'is') {
        if (c.type === 'select') return v === f.value;
        if (c.type === 'multiSelect') return Array.isArray(v) && v.includes(f.value ?? '');
        if (c.type === 'checkbox') return !!v === (f.value !== 'false');
        return norm(txt(c, r)) === val;
      }
      if (c.type === 'multiSelect' && Array.isArray(v)) return v.some((i) => norm(optOf(c, i)?.value ?? '').includes(val));
      return norm(txt(c, r)).includes(val);
    });
  }
  const sorts = (view.sort ?? []).filter((s) => col(s.columnId));
  if (sorts.length) {
    rows = [...rows].sort((a, b) => {
      for (const s of sorts) {
        const c = col(s.columnId)!; const va = a.cells[c.id], vb = b.cells[c.id];
        const ea = empty(c, a), eb = empty(c, b);
        if (ea || eb) { if (ea && eb) continue; return ea ? 1 : -1; }
        const fa = c.type === 'formula' ? formulaSortValue(db, env, a, c) : null, fb = c.type === 'formula' ? formulaSortValue(db, env, b, c) : null;
        const cmp = c.type === 'number' ? Number(va) - Number(vb) : typeof fa === 'number' && typeof fb === 'number' ? fa - fb : fa instanceof Date && fb instanceof Date ? +fa - +fb : txt(c, a).localeCompare(txt(c, b), 'es', { numeric: true, sensitivity: 'base' });
        if (cmp) return s.dir === 'asc' ? cmp : -cmp;
      }
      return 0;
    });
  }
  return rows;
}

export const cellTitle = (db: Database, r: Row) => String(r.cells[db.columns.find((c) => c.type === 'title')?.id ?? ''] ?? '');

/** Cell value after its column changes type. `undefined` = nothing sensible to convert to: leave the stored value alone. */
export function convertValue(from: Column, to: ColumnType, v: CellValue | undefined, optFor: (label: string) => string): CellValue | undefined {
  if (isEmpty(v) && v !== false) return undefined;
  if (from.type === 'files' || from.type === 'relation' || from.type === 'formula') return undefined; // ids and computed values are not text
  const pick = from.type === 'select' || from.type === 'multiSelect';
  const ids = Array.isArray(v) ? v : typeof v === 'string' && pick ? [v] : [];
  const labels = pick ? ids.map((i) => optOf(from, i)?.value ?? '').filter(Boolean) : from.type === 'checkbox' ? (v ? [tr('Sí')] : []) : v === undefined || v === null ? [] : [String(v)];
  const text = labels.join(', ');
  switch (to) {
    case 'text': case 'url': case 'person': return text || null;
    case 'email': return /^[^\s@<>"',;:()\[\]\\]+@[^\s@<>"',;:()\[\]\\]+\.[^\s@<>"',;:()\[\]\\]+$/.test(text.trim()) && text.length <= 254 ? text.trim() : undefined;
    case 'phone': return /^\+?[0-9()\-. ]{3,30}$/.test(text.trim()) ? text.trim() : undefined;
    case 'number': { const n = Number(text.replace(/[$,\s]/g, '')); return text && Number.isFinite(n) ? n : undefined; }
    case 'checkbox': return /^(s[ií]|yes|true|1|x)$/i.test(text) ? true : undefined;
    case 'date': return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
    case 'select': return pick ? ids[0] ?? null : labels.length ? optFor(text) : undefined;
    case 'multiSelect': return pick ? ids : from.type === 'text' || from.type === 'title' ? text.split(',').map((x) => x.trim()).filter(Boolean).map(optFor) : labels.map(optFor);
    default: return undefined;
  }
}
