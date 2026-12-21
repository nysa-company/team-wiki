// Formula columns: a small, safe expression language. Shared by the server (search text) and the web (cells, filter, sort).
// NO eval / Function: a hand-written tokenizer + recursive-descent parser + tree walker over a fixed set of functions.
// Grammar:  or → and → equality (== !=) → relational (< <= > >=) → additive (+ -) → multiplicative (* /) → unary (- !) → call | literal | ( expr )
// Functions: prop("Nombre") if(c, a, b) concat(...) length(x) round(n, d) now() dateBetween(a, b, "days")
// Values: number | string | boolean | Date | null. Anything wrong throws FormulaError; callers show "Error", never crash.
import type { CellValue, Column } from './contract.ts';
import { tr } from './i18n.ts';

export type FVal = number | string | boolean | Date | null;
export class FormulaError extends Error {}

const MAX_SRC = 1000; // characters
const MAX_DEPTH = 40; // nesting of parentheses / calls / unary operators
const MAX_STEPS = 5000; // evaluated nodes per formula
const MAX_TEXT = 100_000; // longest string a formula may build
const fail = (m: string): never => { throw new FormulaError(m); };

// ───────── tokenizer ─────────
type Tok = { t: 'num'; v: number } | { t: 'str'; v: string } | { t: 'id'; v: string } | { t: 'op'; v: string } | { t: 'end' };
const OPS = ['==', '!=', '<=', '>=', '&&', '||', '+', '-', '*', '/', '<', '>', '!', '(', ')', ','];

function tokenize(src: string): Tok[] {
  if (src.length > MAX_SRC) fail(tr('La fórmula es demasiado larga'));
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(\d+(\.\d*)?|\.\d+)/.exec(src.slice(i))!;
      out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (c === '"' || c === "'") {
      let s = ''; i++;
      for (;;) {
        if (i >= src.length) fail(tr('Texto sin cerrar'));
        const d = src[i++];
        if (d === c) break;
        if (d === '\\') { const e = src[i++]; s += e === 'n' ? '\n' : e === 't' ? '\t' : (e ?? ''); } else s += d;
      }
      out.push({ t: 'str', v: s }); continue;
    }
    if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!; out.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) fail(tr('Carácter no permitido: {0}', c));
    out.push({ t: 'op', v: op! }); i += op!.length;
  }
  out.push({ t: 'end' });
  return out;
}

// ───────── parser ─────────
export type Node =
  | { k: 'lit'; v: number | string | boolean }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'un'; op: string; a: Node };

export function parseFormula(src: string): Node {
  const toks = tokenize(src);
  let p = 0, depth = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => { const t = peek(); return t.t === 'op' && t.v === v; };
  const deeper = <T>(f: () => T): T => { if (++depth > MAX_DEPTH) fail(tr('La fórmula está demasiado anidada')); try { return f(); } finally { depth--; } };
  const levels: string[][] = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/']];
  const binary = (lv: number): Node => {
    if (lv === levels.length) return unary();
    let a = binary(lv + 1);
    for (;;) {
      const t = peek();
      if (t.t !== 'op' || !levels[lv].includes(t.v)) return a;
      p++;
      a = { k: 'bin', op: t.v, a, b: binary(lv + 1) };
    }
  };
  const unary = (): Node => {
    const t = peek();
    if (t.t === 'op' && (t.v === '-' || t.v === '!')) { p++; return deeper(() => ({ k: 'un', op: t.v, a: unary() })); }
    return primary();
  };
  const primary = (): Node => {
    const t = toks[p++];
    if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'op' && t.v === '(') { const e = deeper(() => binary(0)); if (!isOp(')')) fail(tr('Falta )')); p++; return e; }
    if (t.t === 'id') {
      if (t.v === 'true' || t.v === 'false') return { k: 'lit', v: t.v === 'true' };
      if (!isOp('(')) return fail(tr('«{0}» no se entiende (¿falta prop("…")?)', t.v));
      p++;
      const args: Node[] = [];
      if (isOp(')')) p++;
      else for (;;) {
        args.push(deeper(() => binary(0)));
        if (isOp(',')) { p++; continue; }
        if (isOp(')')) { p++; break; }
        fail(tr('Falta , o )'));
      }
      return { k: 'call', name: t.v.toLowerCase(), args };
    }
    return fail(tr('Fórmula incompleta'));
  };
  const root = binary(0);
  if (peek().t !== 'end') fail(tr('Sobra texto al final de la fórmula'));
  return root;
}

// ───────── evaluation ─────────
const truthy = (v: FVal): boolean => v !== null && v !== false && v !== 0 && v !== '' && !(typeof v === 'number' && Number.isNaN(v));
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

/** Canonical text (also stored in the search index), so always Spanish; the UI translates yes/no when it shows them. */
export function formulaText(v: FVal): string {
  if (v === null) return '';
  if (v instanceof Date) return Number.isNaN(+v) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'boolean') return v ? 'Sí' : 'No';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 1e10) / 1e10) : '';
  return v;
}
const toNum = (v: FVal): number => {
  if (v === null || v === '') return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return +v;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : fail(tr('«{0}» no es un número', v.slice(0, 30)));
};
const toDate = (v: FVal): Date => {
  if (v instanceof Date) return v;
  if (typeof v === 'string' && DATE_RE.test(v)) { const d = new Date(v.length === 10 ? `${v}T00:00:00Z` : v); if (!Number.isNaN(+d)) return d; }
  return fail(tr('Se esperaba una fecha'));
};
const str = (s: string): string => (s.length > MAX_TEXT ? fail(tr('El texto es demasiado largo')) : s);
/** "Today" in the viewer's calendar, as a UTC instant, so it lines up with date cells ('YYYY-MM-DD' = UTC midnight). */
export const localNow = (): Date => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000);

export interface EvalEnv { prop: (name: string) => FVal; now?: () => Date }

export function evalNode(n: Node, env: EvalEnv, budget = { steps: 0 }): FVal {
  if (++budget.steps > MAX_STEPS) fail(tr('La fórmula es demasiado larga'));
  const ev = (x: Node) => evalNode(x, env, budget);
  switch (n.k) {
    case 'lit': return n.v;
    case 'un': { const v = ev(n.a); return n.op === '-' ? -toNum(v) : !truthy(v); }
    case 'bin': {
      if (n.op === '&&') { const a = ev(n.a); return truthy(a) ? truthy(ev(n.b)) : false; }
      if (n.op === '||') { const a = ev(n.a); return truthy(a) ? true : truthy(ev(n.b)); }
      const a = ev(n.a), b = ev(n.b);
      switch (n.op) {
        case '+': return typeof a === 'string' || typeof b === 'string' ? str(formulaText(a) + formulaText(b)) : toNum(a) + toNum(b);
        case '-': return toNum(a) - toNum(b);
        case '*': return toNum(a) * toNum(b);
        case '/': { const d = toNum(b); return d === 0 ? fail(tr('División entre cero')) : toNum(a) / d; }
        default: {
          let c: number;
          if (a instanceof Date && b instanceof Date) c = +a - +b;
          else if (typeof a === 'number' && typeof b === 'number') c = a - b;
          else { const x = formulaText(a), y = formulaText(b); c = x < y ? -1 : x > y ? 1 : 0; }
          return n.op === '==' ? c === 0 : n.op === '!=' ? c !== 0 : n.op === '<' ? c < 0 : n.op === '<=' ? c <= 0 : n.op === '>' ? c > 0 : c >= 0;
        }
      }
    }
    case 'call': {
      const { name, args } = n;
      const want = (min: number, max = min) => { if (args.length < min || args.length > max) fail(tr('{0}() recibe {1} argumentos', name, min === max ? min : tr('{0} a {1}', min, max))); };
      switch (name) {
        case 'prop': { want(1); const k = ev(args[0]); return typeof k === 'string' ? env.prop(k) : fail(tr('prop() necesita el nombre entre comillas')); }
        case 'if': { want(3); return truthy(ev(args[0])) ? ev(args[1]) : ev(args[2]); } // only the chosen branch runs
        case 'concat': return str(args.map((a) => formulaText(ev(a))).join(''));
        case 'length': { want(1); return formulaText(ev(args[0])).length; }
        case 'round': {
          want(1, 2);
          const x = toNum(ev(args[0])); const d = args[1] ? toNum(ev(args[1])) : 0;
          if (!Number.isInteger(d) || d < 0 || d > 10) fail(tr('round(): los decimales van de 0 a 10'));
          const f = 10 ** d; return Math.round((x + Number.EPSILON * Math.sign(x)) * f) / f;
        }
        case 'now': { want(0); return env.now ? env.now() : localNow(); }
        case 'datebetween': {
          want(3);
          const ms = +toDate(ev(args[0])) - +toDate(ev(args[1]));
          const u = ev(args[2]);
          const per: Record<string, number> = { days: 86_400_000, weeks: 604_800_000, hours: 3_600_000, minutes: 60_000, seconds: 1000 };
          if (typeof u === 'string' && Object.hasOwn(per, u)) return Math.trunc(ms / per[u]);
          if (u === 'months' || u === 'years') {
            const a = toDate(ev(args[0])), b = toDate(ev(args[1]));
            const m = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth() - (a.getUTCDate() < b.getUTCDate() && ms > 0 ? 1 : 0) + (a.getUTCDate() > b.getUTCDate() && ms < 0 ? 1 : 0);
            return u === 'months' ? m : Math.trunc(m / 12);
          }
          return fail(tr('Unidad no válida: usa "days", "weeks", "hours", "minutes", "months" o "years"'));
        }
        default: return fail(tr('Función desconocida: {0}', name));
      }
    }
  }
}

export type FormulaResult = { ok: true; value: FVal } | { ok: false; error: string };

/** Never throws. */
export function runFormula(src: string, env: EvalEnv): FormulaResult {
  try { return { ok: true, value: evalNode(parseFormula(src), env) }; } catch (e) {
    return { ok: false, error: e instanceof FormulaError ? e.message : tr('Error en la fórmula') };
  }
}

// ───────── formula over a database row ─────────
export type FCol = Pick<Column, 'id' | 'name' | 'type' | 'options' | 'formula'>;
export interface RowCtx {
  columns: FCol[];
  cells: Record<string, CellValue | undefined>;
  /** titles of related rows for a relation cell (the web knows them; the server does not and leaves relations out) */
  relTitles?: (col: FCol, ids: string[]) => string[];
  /** names of attached files */
  fileNames?: (ids: string[]) => string[];
  now?: () => Date;
}

/** A cell as a formula value. */
function propValue(col: FCol, ctx: RowCtx, seen: Set<string>): FVal {
  const v = ctx.cells[col.id];
  const ids = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  switch (col.type) {
    case 'number': return typeof v === 'number' ? v : null;
    case 'checkbox': return v === true;
    case 'date': return typeof v === 'string' && v ? v : null;
    case 'select': return col.options?.find((o) => o.id === v)?.value ?? null;
    case 'multiSelect': return ids.map((i) => col.options?.find((o) => o.id === i)?.value ?? '').filter(Boolean).join(', ');
    case 'relation': return ctx.relTitles ? ctx.relTitles(col, ids).join(', ') : '';
    case 'files': return ids.length;
    case 'formula': {
      if (seen.has(col.id)) return fail(tr('Referencia circular'));
      const r = formulaOfCell(col, ctx, new Set(seen).add(col.id));
      return r.ok ? r.value : fail(r.error);
    }
    default: return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
  }
}

function formulaOfCell(col: FCol, ctx: RowCtx, seen: Set<string>): FormulaResult {
  return runFormula(col.formula ?? '', {
    now: ctx.now,
    prop: (name) => {
      const c = ctx.columns.find((x) => x.name === name);
      return c ? propValue(c, ctx, seen) : fail(tr('No existe la propiedad «{0}»', name.slice(0, 40)));
    },
  });
}

/** Result of a formula column for one row. An empty formula is an empty cell. */
export function computeFormula(col: FCol, ctx: RowCtx): FormulaResult {
  return col.formula?.trim() ? formulaOfCell(col, ctx, new Set([col.id])) : { ok: true, value: null };
}
