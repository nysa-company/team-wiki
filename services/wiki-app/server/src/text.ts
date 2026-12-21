import { computeFormula, formulaText } from '../../shared/formula.ts';

// Search text: lowercase, accents removed, one output char per input char (so match offsets in the folded text
// are valid offsets in the original, which is what the snippet needs). ñ is a letter of its own (año ≠ ano) and stays.
export const fold = (s: string): string =>
  Array.from(s.normalize('NFC'), (c) => {
    if (c === '\u00f1' || c === '\u00d1') return '\u00f1';
    const f = c.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    return f.length === 1 ? f : f.length === 0 ? ' ' : c;
  }).join('');

type Json = unknown;
const inline = (xs: Json): string =>
  Array.isArray(xs)
    ? xs.map((x: any) => (x?.type === 'text' ? String(x.text ?? '') : x?.type === 'link' ? inline(x.content) : '')).join('')
    : '';

/** Plain text of BlockNote blocks (recursive), one line per block. */
export function blocksText(blocks: Json): string {
  if (!Array.isArray(blocks)) return '';
  const out: string[] = [];
  for (const b of blocks as any[]) {
    const c = b?.content;
    if (Array.isArray(c)) out.push(inline(c));
    else if (c?.type === 'tableContent') for (const r of c.rows ?? []) out.push((r.cells ?? []).map((x: any) => inline(x.content)).join(' '));
    if (b?.props?.caption) out.push(String(b.props.caption));
    if (Array.isArray(b?.children)) out.push(blocksText(b.children));
  }
  return out.filter(Boolean).join('\n');
}

export const pagePlainText = (title: string, content: Json): string => `${title}\n${blocksText(content)}`;
/** Title, body and page property values (Estado, Dueño…), folded. */
export const searchTextOf = (title: string, content: Json, props: Record<string, unknown> = {}): string =>
  fold([pagePlainText(title, content), ...Object.values(props ?? {}).filter((v): v is string => typeof v === 'string' && !!v.trim())].join('\n'));

/** Singular-ish stem of a folded search word, so "procesos"/"vacaciones" also find "proceso"/"vacacion". Matching is by substring, so a stem finds both forms. */
export const stem = (w: string): string => (w.length >= 6 && w.endsWith('es') ? w.slice(0, -2) : w.length >= 4 && w.endsWith('s') ? w.slice(0, -1) : w);

/** Edit distance (adjacent swaps count 1), capped: returns > max as soon as it cannot be within max. */
export function editDistance(a: string, b: string, max: number): number {
  // ñ for n (or the reverse) makes a different word, not a typo
  if (a.split('\u00f1').length !== b.split('\u00f1').length) return max + 1;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
}

type Col = { id: string; name?: string; type: string; options?: { id: string; value: string }[]; formula?: string };
/** Text of a database row's cells, in column order (select options resolved from ids). Dates and checkboxes are not text.
 *  Files and relations are left out on purpose: ids are not text, and a related row's title may live on a page this viewer cannot see. */
export function rowText(columns: Col[], cells: Record<string, unknown>): string {
  const out: string[] = [];
  for (const c of columns) {
    const v = cells?.[c.id];
    if (c.type === 'select' || c.type === 'multiSelect') for (const id of Array.isArray(v) ? v : [v]) { const o = c.options?.find((x) => x.id === id); if (o) out.push(o.value); }
    else if (c.type === 'files' || c.type === 'relation') continue;
    else if (c.type === 'formula') {
      const r = computeFormula(c as any, { columns: columns as any, cells: cells as any });
      if (r.ok) { const t = formulaText(r.value).trim(); if (t) out.push(t); }
    }
    else if (c.type === 'number') { if (typeof v === 'number') out.push(String(v)); }
    else if (typeof v === 'string') { if (v.trim()) out.push(v.trim()); }
    else if (Array.isArray(v)) out.push(...v.map(String));
  }
  return out.join(' · ');
}

/** The editor refuses to open a page where a run of text is `code` and also bold/italic/… or a link (its code mark excludes every other mark): plain code wins over styles, a link wins over code. Returns the same array when nothing needs fixing. */
export function fixCodeStyles<T>(blocks: T): T {
  if (!Array.isArray(blocks)) return blocks;
  const noCode = (y: any) => (y?.styles?.code ? { ...y, styles: Object.fromEntries(Object.entries(y.styles).filter(([k]) => k !== 'code')) } : y);
  const fixInline = (xs: any[]): any[] => xs.map((x) => (x?.type === 'link' ? { ...x, content: (x.content ?? []).map(noCode) } : x?.styles?.code && Object.keys(x.styles).length > 1 ? { ...x, styles: { code: true } } : x));
  const walk = (bs: any[]): any[] => bs.map((b) => {
    const c = b?.content;
    const content = Array.isArray(c) ? fixInline(c) : c?.type === 'tableContent' ? { ...c, rows: (c.rows ?? []).map((r: any) => ({ ...r, cells: (r.cells ?? []).map((x: any) => (Array.isArray(x) ? fixInline(x) : { ...x, content: fixInline(x.content ?? []) })) })) } : c;
    return { ...b, ...(c !== undefined ? { content } : {}), ...(Array.isArray(b?.children) ? { children: walk(b.children) } : {}) };
  });
  return walk(blocks) as T;
}
