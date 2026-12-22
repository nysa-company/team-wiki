import type { CellValue, Column, Database, Row, SelectOption } from '../../shared/contract.ts';
import { convertValue, fileNames, formulaCellText, nextColor, optOf, relTitles, type DbEnv } from './dbutil.ts';
import { norm } from './norm.ts';
import { tr } from '../../shared/i18n.ts';

export const CSV_MAX_ROWS = 2000;

/** Excel in Spanish saves Windows-1252 and separates with `;`. */
export function decodeCsv(bytes: ArrayBuffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

export function parseCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const head = s.replace(/"(?:[^"]|"")*"/g, '').split(/\r?\n/, 1)[0];
  const sep = [',', ';', '\t'].map((d) => [d, head.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c !== '"') cell += c; else if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

// A spreadsheet runs a cell that starts with = + - @ as a formula. Plain numbers and phones are left as they are.
const RISKY = /^[=@\t\r]|^[+-](?![\d\s().,-]*$)/;
export const toCsv = (rows: string[][]): string => '\uFEFF' + rows.map((r) => r.map((x) => { const v = RISKY.test(x) ? `'${x}` : x; return /[",;\n\r\t]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(',')).join('\r\n');

export function csvText(db: Database, env: DbEnv, r: Row, c: Column): string {
  const v = r.cells[c.id];
  if (c.type === 'formula') return formulaCellText(db, env, r, c);
  if (c.type === 'relation') return relTitles(env, v).join(', ');
  if (c.type === 'files') return fileNames(env, v).join(', ');
  if (c.type === 'checkbox') return v ? tr('Sí') : 'No';
  if (c.type === 'select') return optOf(c, v)?.value ?? '';
  if (c.type === 'multiSelect') return Array.isArray(v) ? v.map((i) => optOf(c, i)?.value ?? '').filter(Boolean).join(', ') : '';
  return v === undefined || v === null ? '' : String(v);
}

/** dd/mm/yyyy (or yyyy-mm-dd) → yyyy-mm-dd; undefined when it is not a real day. */
function isoDate(s: string): string | undefined {
  const a = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s), b = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  const [y, m, d] = a ? [a[1], a[2], a[3]] : b ? [b[3], b[2], b[1]] : [];
  if (!y) return undefined;
  const iso = `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`, t = new Date(`${iso}T12:00:00Z`);
  return !isNaN(+t) && t.toISOString().slice(0, 10) === iso ? iso : undefined;
}

export interface CsvPlan { columns: Column[]; matched: string[]; added: string[]; skipped: string[]; rows: Record<string, CellValue>[]; lost: number }
/** Matches headers to properties by name; the rest become text properties. Nothing is changed until the person confirms. */
export function planImport(db: Database, table: string[][], uid: () => string): CsvPlan {
  const [head = [], ...body] = table;
  const columns: Column[] = db.columns.map((c) => ({ ...c, options: c.options && [...c.options] }));
  const used = new Set<string>(), added: string[] = [], matched: string[] = [], skipped: string[] = [];
  const target: (Column | null)[] = head.map((h) => { const c = columns.find((x) => !used.has(x.id) && norm(x.name.trim()) === norm(h.trim())); if (c) used.add(c.id); return c ?? null; });
  const title = columns.find((c) => c.type === 'title')!;
  if (!used.has(title.id)) { const i = target.indexOf(null); if (i >= 0) target[i] = title; }
  head.forEach((h, i) => {
    const c = target[i];
    if (c && ['files', 'relation', 'formula'].includes(c.type)) { skipped.push(c.name); target[i] = null; }
    else if (c) matched.push(c.name);
    else if (h.trim() || body.some((r) => r[i]?.trim())) { const n: Column = { id: uid(), name: h.trim() || tr('Columna {0}', i + 1), type: 'text' }; columns.push(n); target[i] = n; added.push(n.name); }
  });
  const text: Column = { id: '', name: '', type: 'text' };
  let lost = 0;
  const rows = body.map((r) => {
    const cells: Record<string, CellValue> = {};
    target.forEach((c, i) => {
      const s = (r[i] ?? '').trim().replace(/^'(?=[=+\-@])/, ''); if (!c || !s) return;
      const optFor = (label: string) => {
        let o: SelectOption | undefined = c.options?.find((x) => norm(x.value) === norm(label));
        if (!o) (c.options ??= []).push((o = { id: uid(), value: label, color: nextColor(c) }));
        return o.id;
      };
      const v = c.type === 'title' ? s : c.type === 'date' ? isoDate(s) : c.type === 'checkbox' && /^(no|false|0)$/i.test(s) ? false : convertValue(text, c.type, s, optFor);
      if (v === undefined) lost++; else cells[c.id] = v;
    });
    return cells;
  });
  return { columns, matched, added, skipped, rows, lost };
}
