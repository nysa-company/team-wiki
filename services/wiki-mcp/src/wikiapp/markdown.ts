// Markdown <-> wiki-app blocks (BlockNote JSON, see services/wiki-app/shared/contract.ts). Pure functions, no I/O.
// Rule that keeps edits safe: a block is shown as markdown ONLY if parse(render(block)) gives back the same block
// (same content, same props except defaults). Anything else (image, file, database, toggle, colored text, underline...)
// is shown as a line `⟦bloque <id> <tipo>⟧`; on edit that block is kept in place, and a deleted token deletes that block.
// Untouched blocks keep their original JSON (ids, colors...): only changed blocks are rebuilt from markdown.
// Types are local on purpose: this service deploys on its own, it cannot import from ../wiki-app.

export interface Block { id?: string; type: string; props?: Record<string, any>; content?: any; children?: Block[] }
import { DB_HEADER_RE, DB_TRAILER_RE, renderDatabaseSection, type Db } from './db-render.ts';
import { tr } from '../i18n.ts';

/** Public address of the wiki: wiki files are written as `${WIKI_PUBLIC_URL}/api/files/<id>` (the route the app serves; `/files/<id>` is accepted too). */
export const WIKI_PUBLIC_URL = (process.env.WIKI_APP_PUBLIC_URL?.trim() || 'http://localhost:3100').replace(/\/+$/, '');
const FILE_URL_RE = /^\/(?:api\/)?files\/([^/?#\s]+)$/;
const toMdUrl = (u: string) => (u.startsWith('file:') ? `${WIKI_PUBLIC_URL}/api/files/${u.slice(5)}` : u);
const fromMdUrl = (u: string) => { const m = u.startsWith(`${WIKI_PUBLIC_URL}/`) && FILE_URL_RE.exec(u.slice(WIKI_PUBLIC_URL.length)); return m ? `file:${m[1]}` : u; };

/** Extra read-time data for rendering: databases by id (null = no access / not found). */
export interface RenderCtx { dbs?: Map<string, Db | null> }
type Style = Record<string, unknown>;
type Inl = any;

const COLORS: Record<string, string> = { '📌': 'yellow', '⚠️': 'orange', 'ℹ️': 'gray', '✅': 'green', '🔒': 'red' };
// a callout whose colour is not its emoji's usual one carries it as `> 💡{amarillo} texto`
const COLOR_ES: Record<string, string> = { default: 'normal', gray: 'gris', brown: 'cafe', orange: 'naranja', yellow: 'amarillo', green: 'verde', blue: 'azul', purple: 'morado', pink: 'rosa', red: 'rojo' };
const COLOR_EN = Object.fromEntries(Object.entries(COLOR_ES).map(([en, es]) => [es, en]));
const COLOR_TAG = /^\{([a-z]+)\}\s*/;
const LIST_RE = /^(\s*)([-*]|\d+\.)\s+(?:\[( |x)\]\s+)?(.*)$/;
const TABLE_SEP = /^\|[\s:|-]+\|$/;
const EMOJI_RE = /^(\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}️?)*)\s*/u;
const EMBED_RE = /^\[▶\uFE0F? ?Insertar\]\((https:\/\/[^)\s]+)\)$/;
const PH_RE = /^⟦bloque\s+([^\s⟧]+)(?:\s[^⟧]*)?⟧$/;
const INLINE_RE = /\*\*(.+?)\*\*|~~(.+?)~~|\[([^\]]*)\]\(([^)\s]+)\)|`([^`]+)`|\*([^*]+)\*/g;

// ---------- inline ----------

const BR_RE = /<br\s*\/?>/gi;

export function parseInline(s: string, styles: Style = {}): Inl[] {
  const out: Inl[] = [];
  const plain = (t: string) => { if (t) out.push({ type: 'text', text: t.replace(BR_RE, '\n'), styles: { ...styles } }); };
  let last = 0;
  for (const m of s.matchAll(INLINE_RE)) {
    plain(s.slice(last, m.index));
    if (m[1] !== undefined) out.push(...parseInline(m[1], { ...styles, bold: true }));
    else if (m[2] !== undefined) out.push(...parseInline(m[2], { ...styles, strike: true }));
    else if (m[4] !== undefined) {
      if (m[4].startsWith('wiki:')) out.push({ type: 'pageMention', props: { pageId: m[4].slice(5) } });
      else out.push({ type: 'link', href: m[4], content: parseInline(m[3], styles).filter((x) => x.type === 'text') });
    } else if (m[5] !== undefined) out.push({ type: 'text', text: m[5].replace(BR_RE, '\n'), styles: { ...styles, code: true } });
    else out.push(...parseInline(m[6], { ...styles, italic: true }));
    last = m.index + m[0].length;
  }
  plain(s.slice(last));
  return out;
}

export function renderInline(items: Inl[] | undefined, titleOf?: (id: string) => string | undefined): string {
  return (items ?? []).map((it) => {
    if (it.type === 'pageMention') return `[${(titleOf?.(it.props.pageId) ?? tr('página')).replace(/[[\]]/g, '')}](wiki:${it.props.pageId})`;
    if (it.type === 'link') return `[${renderInline(it.content)}](${it.href})`;
    let s: string = (it.text ?? '').replace(/\n/g, '<br>'); // a line break inside a block (Shift+Enter) stays on one markdown line
    const st = it.styles ?? {};
    if (st.code) s = `\`${s}\``;
    if (st.italic) s = `*${s}*`;
    if (st.strike) s = `~~${s}~~`;
    if (st.bold) s = `**${s}**`;
    return s;
  }).join('');
}

/** Canonical form of inline content: adjacent equal-style text merged, default colors and false flags dropped. */
function normInline(items: Inl[] | undefined): any[] {
  const out: any[] = [];
  for (const it of items ?? []) {
    if (it.type === 'pageMention') out.push({ m: it.props.pageId });
    else if (it.type === 'link') out.push({ l: it.href, c: normInline(it.content) });
    else if (it.text) {
      const s: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(it.styles ?? {}).sort()) if (v && v !== 'default') s[k] = v;
      const last = out[out.length - 1];
      if (last && 't' in last && JSON.stringify(last.s) === JSON.stringify(s)) last.t += it.text;
      else out.push({ t: it.text, s });
    }
  }
  return out;
}

// ---------- block signature (what a block means, minus ids and defaults) ----------

const cellContent = (c: any): Inl[] => (Array.isArray(c) ? c : c?.content ?? []);
const cellProps = (c: any): Record<string, unknown> => {
  const p = { ...(Array.isArray(c) ? {} : c?.props ?? {}) } as Record<string, unknown>;
  for (const k of ['colspan', 'rowspan']) if (p[k] === 1) delete p[k];
  for (const k of ['textColor', 'backgroundColor']) if (p[k] === 'default') delete p[k];
  if (p.textAlignment === 'left') delete p.textAlignment;
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined).sort());
};

function normProps(b: Block): Record<string, unknown> {
  const p: Record<string, any> = { ...(b.props ?? {}) };
  for (const k of ['textColor', 'backgroundColor']) if (p[k] === 'default') delete p[k];
  if (p.textAlignment === 'left') delete p.textAlignment;
  if (b.type === 'heading' && !p.isToggleable) delete p.isToggleable;
  if (b.type === 'numberedListItem' && p.start === 1) delete p.start;
  if (b.type === 'checkListItem') p.checked = !!p.checked;
  if (b.type === 'codeBlock') p.language = p.language || 'text';
  if (b.type === 'callout') p.color ??= 'gray';
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined).sort());
}

const MEDIA = new Set(['image', 'file', 'video', 'audio']);
const fileName = (b: Block) => String(b.props?.name || b.props?.caption || 'archivo');

export function sig(b: Block): string {
  let c: unknown;
  if (MEDIA.has(b.type)) { // only what markdown can say: url + one label (width, alignment... are kept on untouched blocks)
    const url = String(b.props?.url ?? '');
    return JSON.stringify({ t: b.type, p: b.type === 'image' ? { url, caption: String(b.props?.caption || b.props?.name || '') } : { url, name: fileName(b) } });
  }
  if (b.content?.type === 'tableContent') c = (b.content.rows ?? []).map((r: any) => (r.cells ?? []).map((x: any) => ({ c: normInline(cellContent(x)), p: cellProps(x) })));
  else if (Array.isArray(b.content)) c = normInline(b.content);
  return JSON.stringify({ t: b.type, p: normProps(b), c, k: (b.children ?? []).map(sig) });
}

// ---------- markdown -> blocks ----------

/** `{ db }` = a rendered database section (read-only output of leer_pagina) found in the markdown; `raw` is its text. */
export type Parsed = Block | { ph: string } | { db: string; raw: string };
const isPh = (x: Parsed): x is { ph: string } => 'ph' in x;
const isDb = (x: Parsed): x is { db: string; raw: string } => 'db' in x;

/** Index of the line closing the container opened at `start` (nesting counted, code fences skipped), or lines.length. */
function closer(lines: string[], start: number, open: RegExp, close: RegExp): number {
  let depth = 1, fence = false;
  for (let j = start + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (t.startsWith('```')) fence = !fence;
    else if (fence) continue;
    else if (open.test(t)) depth++;
    else if (close.test(t) && --depth === 0) return j;
  }
  return lines.length;
}
const DETAILS_OPEN = /^<details><summary>.*<\/summary>$/, DETAILS_CLOSE = /^<\/details>$/;
const COLS_OPEN = /^:::columnas?(\s.*)?$/, COLS_CLOSE = /^:::$/;

/** Blocks inside a toggle or column: no placeholders or database sections allowed there. */
function parseNested(md: string): Block[] {
  return parseBlocks(md).map((p) => {
    if (isPh(p) || isDb(p)) throw new Error(tr('Dentro de una lista desplegable o de una columna no se pueden usar marcadores ⟦bloque …⟧ ni tablas de bases de datos.'));
    return p;
  });
}

const mk = (type: string, props: Record<string, unknown>, content?: unknown): Block => ({ type, props, ...(content === undefined ? {} : { content }), children: [] });

/** Adds a list item line to `roots`/`stack` (stack = open list items by depth). Returns false when the line is not a list item. */
function addItem(roots: Block[], stack: Block[], line: string): boolean {
  const m = LIST_RE.exec(line);
  if (!m) return false;
  const type = m[3] !== undefined ? 'checkListItem' : /\d/.test(m[2]) ? 'numberedListItem' : 'bulletListItem';
  const b = mk(type, type === 'checkListItem' ? { checked: m[3] === 'x' } : {}, parseInline(m[4]));
  const depth = Math.min(Math.floor(m[1].length / 2), stack.length); // over-indented items attach to the deepest open item
  stack.length = depth;
  (depth ? stack[depth - 1].children! : roots).push(b);
  stack[depth] = b;
  return true;
}

const splitRow = (row: string): string[] => row.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

export function parseBlocks(md: string): Parsed[] {
  const lines = md.replace(/\r/g, '').split('\n');
  const out: Parsed[] = [];
  const stack: Block[] = [];
  for (let i = 0; i < lines.length; ) {
    const L = lines[i], T = L.trim();
    let m: RegExpMatchArray | null;
    if (!T) { i++; continue; }
    if (addItem(out as Block[], stack, L)) { i++; continue; }
    stack.length = 0;
    if (T === '&nbsp;') (out.push(mk('paragraph', {}, [])), i++);
    else if (T === '[TOC]') (out.push(mk('toc', {})), i++);
    else if ((m = T.match(EMBED_RE))) (out.push(mk('embed', { url: m[1] })), i++);
    else if ((m = T.match(PH_RE))) (out.push({ ph: m[1] }), i++);
    else if ((m = T.match(/^```(.*)$/))) {
      const code: string[] = [];
      for (i++; i < lines.length && lines[i].trim() !== '```'; i++) code.push(lines[i]);
      i++;
      out.push(mk('codeBlock', { language: m[1].trim() || 'text' }, code.length ? [{ type: 'text', text: code.join('\n'), styles: {} }] : []));
    } else if (T.startsWith('|')) {
      const rows: string[][] = [];
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) if (!TABLE_SEP.test(lines[i].trim())) rows.push(splitRow(lines[i].trim()));
      const ncol = Math.max(...rows.map((r) => r.length));
      out.push(mk('table', {}, {
        type: 'tableContent', headerRows: 1,
        rows: rows.map((r) => ({ cells: Array.from({ length: ncol }, (_, c) => ({ type: 'tableCell', content: parseInline(r[c] ?? ''), props: {} })) })),
      }));
    } else if ((m = T.match(/^<details><summary>(.*)<\/summary>(.*)$/)) && (m[2].trim() === '</details>' || !m[2].trim())) {
      const kids: Block[] = [];
      if (m[2].trim()) i++;
      else {
        const end = closer(lines, i, DETAILS_OPEN, DETAILS_CLOSE);
        kids.push(...parseNested(lines.slice(i + 1, end).join('\n')));
        i = end + 1;
      }
      out.push({ ...mk('toggleListItem', {}, parseInline(m[1])), children: kids });
    } else if (T === ':::columnas') {
      const end = closer(lines, i, COLS_OPEN, COLS_CLOSE);
      const cols: Block[] = [];
      for (let j = i + 1; j < end; j++) {
        const cm = lines[j].trim().match(/^:::columna(?:\s+(\S+))?$/);
        if (!cm) continue;
        const ce = Math.min(closer(lines, j, COLS_OPEN, COLS_CLOSE), end);
        const w = Number(cm[1]);
        const kids = parseNested(lines.slice(j + 1, ce).join('\n'));
        cols.push({ ...mk('column', { width: Number.isFinite(w) && w > 0 ? w : 1 }), children: kids.length ? kids : [mk('paragraph', {}, [])] });
        j = ce;
      }
      i = end + 1;
      if (cols.length) out.push({ ...mk('columnList', {}), children: cols });
    } else if ((m = T.match(DB_HEADER_RE))) {
      const raw = [T];
      for (i++; i < lines.length && lines[i].trim().startsWith('|'); i++) raw.push(lines[i].trim());
      if (i < lines.length && DB_TRAILER_RE.test(lines[i].trim())) raw.push(lines[i++].trim());
      out.push({ db: m[1], raw: raw.join('\n') });
    } else if ((m = T.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/))) (out.push(mk('image', { url: fromMdUrl(m[2]), caption: m[1], name: '' })), i++);
    else if ((m = T.match(/^\[(📎|🎬|🔊) (.+)\]\(([^)\s]+)\)$/))) (out.push(mk(m[1] === '📎' ? 'file' : m[1] === '🎬' ? 'video' : 'audio', { url: fromMdUrl(m[3]), name: m[2], caption: '' })), i++);
    else if ((m = L.match(/^(#{1,6})\s+(.*)$/))) (out.push(mk('heading', { level: Math.min(m[1].length, 3) }, parseInline(m[2]))), i++);
    else if (/^---+$/.test(T)) (out.push(mk('divider', {})), i++);
    else if (/^>/.test(L)) {
      const body: string[] = [];
      for (; i < lines.length && /^>/.test(lines[i]); i++) body.push(lines[i].replace(/^>\s?/, ''));
      const em = body[0].match(EMOJI_RE);
      if (em) {
        let rest = body[0].slice(em[0].length);
        const tag = rest.match(COLOR_TAG);
        const color = (tag && COLOR_EN[tag[1]]) || COLORS[em[1]] || 'gray';
        if (tag && COLOR_EN[tag[1]]) rest = rest.slice(tag[0].length);
        const b = mk('callout', { emoji: em[1], color }, parseInline(rest.trim()));
        const st: Block[] = [];
        for (const x of body.slice(1)) if (x.trim() && !addItem(b.children!, st, x)) (st.length = 0, b.children!.push(mk('paragraph', {}, parseInline(x.trim()))));
        out.push(b);
      } else for (const x of body) if (x.trim()) out.push(mk('quote', {}, parseInline(x.trim()))); // no emoji: plain quotes, one block per line
    } else (out.push(mk('paragraph', {}, parseInline(T))), i++);
  }
  return out;
}

/** House format (crear_pagina only): blank paragraph before every h2 but the first, divider under every h2 (an explicit one is dropped). */
export function houseFormat(blocks: Block[]): Block[] {
  const out: Block[] = [];
  let seenH2 = false, afterH2 = false;
  for (const b of blocks) {
    if (afterH2 && b.type === 'divider') { afterH2 = false; continue; }
    afterH2 = false;
    const prev = out[out.length - 1];
    if (b.type === 'heading' && b.props?.level === 2) {
      if (seenH2 && !(prev?.type === 'paragraph' && !renderInline(prev.content))) out.push(mk('paragraph', {}, []));
      out.push(b, mk('divider', {}));
      seenH2 = afterH2 = true;
    } else out.push(b);
  }
  return out;
}

// ---------- blocks -> markdown ----------

class Unrepresentable extends Error {}

type TitleOf = ((id: string) => string | undefined) | undefined;

/** Rendered children of a toggle/column: every child must be representable and blank lines separate the isolated types. */
function renderSeq(kids: Block[], titleOf: TitleOf): string[] {
  const out: string[] = [];
  kids.forEach((k, i) => {
    if (k.type === 'database') throw new Unrepresentable();
    if (i && (ISO.has(k.type) || ISO.has(kids[i - 1].type))) out.push('');
    out.push(...renderBlock(k, 0, titleOf));
  });
  return out;
}

function renderBlock(b: Block, depth: number, titleOf: TitleOf): string[] {
  const kids = b.children ?? [];
  const inline = () => renderInline(b.content, titleOf);
  const noKids = () => { if (kids.length) throw new Unrepresentable(); };
  switch (b.type) {
    case 'paragraph': noKids(); return [inline() || '&nbsp;'];
    case 'heading': noKids(); return [`${'#'.repeat(Number(b.props?.level) || 1)} ${inline()}`];
    case 'quote': noKids(); return [`> ${inline()}`];
    case 'divider': noKids(); return ['---'];
    case 'toc': noKids(); return ['[TOC]'];
    case 'embed': noKids(); return [`[▶️ Insertar](${b.props?.url})`];
    case 'bulletListItem': case 'numberedListItem': case 'checkListItem': {
      const mark = b.type === 'numberedListItem' ? '1.' : b.type === 'checkListItem' ? `- [${b.props?.checked ? 'x' : ' '}]` : '-';
      for (const k of kids) if (!/ListItem$/.test(k.type) || k.type === 'toggleListItem') throw new Unrepresentable();
      return [`${'  '.repeat(depth)}${mark} ${inline()}`, ...kids.flatMap((k) => renderBlock(k, depth + 1, titleOf))];
    }
    case 'callout': {
      const emoji = b.props?.emoji ?? 'ℹ️', color = b.props?.color ?? 'gray';
      const tag = color !== (COLORS[emoji] ?? 'gray') && COLOR_ES[color] ? `{${COLOR_ES[color]}}` : '';
      const lines = [`> ${emoji}${tag} ${inline()}`.trimEnd()];
      for (const k of kids) {
        if (k.type !== 'paragraph' && !/ListItem$/.test(k.type)) throw new Unrepresentable();
        lines.push(...renderBlock(k, 0, titleOf).map((l) => `> ${l}`));
      }
      return lines;
    }
    case 'codeBlock': {
      noKids();
      const lang = String(b.props?.language ?? 'text');
      return ['```' + (lang === 'text' ? '' : lang), ...(b.content ?? []).map((x: any) => x.text ?? '').join('').split('\n'), '```'];
    }
    case 'table': {
      noKids();
      const grid: string[][] = (b.content?.rows ?? []).map((r: any) => (r.cells ?? []).map((c: any) => renderInline(cellContent(c), titleOf).replace(/\|/g, '\\|')));
      if (!grid.length || !grid[0].length) throw new Unrepresentable();
      const rows = grid.map((r) => `| ${r.join(' | ')} |`);
      rows.splice(1, 0, `|${grid[0].map(() => '---').join('|')}|`);
      return rows;
    }
    case 'image': {
      noKids();
      if (!b.props?.url) throw new Unrepresentable();
      return [`![${b.props.caption || b.props.name || ''}](${toMdUrl(String(b.props.url))})`];
    }
    case 'file': case 'video': case 'audio': {
      noKids();
      if (!b.props?.url) throw new Unrepresentable();
      return [`[${b.type === 'file' ? '📎' : b.type === 'video' ? '🎬' : '🔊'} ${fileName(b)}](${toMdUrl(String(b.props.url))})`];
    }
    case 'toggleListItem': {
      const body = renderSeq(kids, titleOf);
      return [`<details><summary>${inline()}</summary>${body.length ? '' : '</details>'}`, ...(body.length ? [...body, '</details>'] : [])];
    }
    case 'columnList': {
      if (!kids.length || kids.some((k) => k.type !== 'column' || !(k.children ?? []).length)) throw new Unrepresentable();
      return [':::columnas', ...kids.flatMap((k) => [`:::columna${Number(k.props?.width ?? 1) === 1 ? '' : ` ${k.props!.width}`}`, ...renderSeq(k.children!, titleOf), ':::']), ':::'];
    }
    default: throw new Unrepresentable();
  }
}

const TIPOS: Record<string, string> = {
  image: 'imagen', file: 'archivo', video: 'video', audio: 'audio', columnList: 'columnas', database: 'base de datos', toggleListItem: 'lista desplegable', callout: 'aviso', table: 'tabla',
  codeBlock: 'código', divider: 'separador', paragraph: 'texto con formato', heading: 'texto con formato', quote: 'texto con formato',
  toc: 'índice', embed: 'contenido insertado', synced: 'bloque sincronizado', linkedDatabase: 'vista de una base',
  bulletListItem: 'lista', numberedListItem: 'lista', checkListItem: 'lista',
};

export interface Chunk { id: string; key: string; text: string; ph: boolean; iso: boolean; weight: number; block: Block }
const PH_WEIGHT = 200; // a block we cannot see counts as substantial for the removal guard
const ISO = new Set(['callout', 'table', 'quote', 'codeBlock', 'database']); // need blank lines around them to re-parse as separate blocks

export const blockId = (b: Block, i: number) => b.id || `n${i}`;

/** One chunk per top-level block. */
export function chunksOf(content: Block[], titleOf?: (id: string) => string | undefined, ctx?: RenderCtx): Chunk[] {
  return content.map((block, i) => {
    const id = blockId(block, i);
    if (block.type === 'database') {
      // addressable like a placeholder; its text is the read-only section (see parseBlocks) or a "no access" token
      const dbId = String(block.props?.databaseId ?? '');
      const db = ctx?.dbs?.get(dbId);
      const text = db ? renderDatabaseSection(db) : `⟦bloque ${id} base de datos${ctx?.dbs?.has(dbId) ? ' (sin acceso)' : ''}⟧`;
      return { id, key: `PH:${id}`, text, ph: true, iso: !!db, weight: PH_WEIGHT, block };
    }
    let text: string | null = null;
    try {
      const lines = renderBlock(block, 0, titleOf);
      const back = parseBlocks(lines.join('\n'));
      if (back.length === 1 && !isPh(back[0]) && !isDb(back[0]) && sig(back[0]) === sig(block)) text = lines.join('\n');
    } catch (e) { if (!(e instanceof Unrepresentable)) throw e; }
    if (text === null) return { id, key: `PH:${id}`, text: `⟦bloque ${id} ${TIPOS[block.type] ?? 'bloque desconocido'}${block.type === 'linkedDatabase' && /^[\w-]+$/.test(block.props?.databaseId ?? '') ? ` (id ${block.props!.databaseId}: leer_base)` : ''}⟧`, ph: true, iso: false, weight: PH_WEIGHT, block };
    return { id, key: sig(block), text, ph: false, iso: ISO.has(block.type), weight: Math.max(1, text.length), block };
  });
}

export function blocksToMarkdown(content: Block[], titleOf?: (id: string) => string | undefined, ctx?: RenderCtx): string {
  const cs = chunksOf(content, titleOf, ctx);
  return cs.flatMap((c, i) => (i && (c.iso || cs[i - 1].iso) ? ['', c.text] : [c.text])).join('\n');
}

// ---------- edit planning ----------

/** Longest common subsequence of equal keys, as index pairs (common prefix/suffix trimmed first). */
export function align(A: string[], B: string[]): [number, number][] {
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) (ea--, eb--);
  const pairs: [number, number][] = Array.from({ length: s }, (_, i) => [i, i]);
  const n = ea - s, m = eb - s, w = m + 1;
  // shortcut: a middle section over 25M cells is treated as fully replaced; upgrade to Myers diff if pages ever get that big
  if (n && m && n * m <= 25_000_000) {
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = A[s + i] === B[s + j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (A[s + i] === B[s + j]) (pairs.push([s + i, s + j]), i++, j++);
      else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) i++;
      else j++;
    }
  }
  for (let k = 0; k < A.length - ea; k++) pairs.push([ea + k, eb + k]);
  return pairs;
}

export interface PlanItem { key: string; block: Block; /** index in the current content when this block is kept, else null (new) */ from: number | null }
export interface Plan { items: PlanItem[]; noop: boolean; removedRatio: number; content: Block[]; /** things the caller must tell the person (e.g. edits to read-only database tables that were ignored) */ notes: string[] }

/** `replace`: diff the page's top-level blocks against `markdown`. Reads only. */
export function planReplace(cur: Block[], markdown: string, titleOf?: (id: string) => string | undefined, ctx?: RenderCtx): Plan {
  const chunks = chunksOf(cur, titleOf, ctx);
  const notes: string[] = [];
  const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
  const phIdx = new Map(chunks.map((c, i) => [c.id, i] as const).filter(([id]) => chunks.find((c) => c.id === id)!.ph));
  const seen = new Set<string>();
  const next = parseBlocks(markdown).map((p) => {
    if (isDb(p)) { // the section maps back to its block untouched; table edits are ignored
      const c = chunks.find((x) => x.block.type === 'database' && x.block.props?.databaseId === p.db);
      if (!c) throw new Error(tr('La base de datos {0} no está en esta página. Las bases se crean con crear_base.', p.db));
      if (seen.has(c.id)) throw new Error(tr('La sección de la base {0} está repetida.', p.db));
      seen.add(c.id);
      if (c.text.startsWith('Base de datos') && squash(c.text) !== squash(p.raw)) notes.push(tr('La tabla de la base {0} es solo de lectura y se ignoró lo que cambiaste: las bases se editan con editar_base/agregar_filas.', p.db));
      return { key: `PH:${c.id}`, block: null as Block | null, ph: c.id };
    }
    if (isPh(p)) {
      if (!phIdx.has(p.ph)) throw new Error(tr('El marcador ⟦bloque {0}⟧ no corresponde a ningún bloque de esta página.', p.ph));
      if (seen.has(p.ph)) throw new Error(tr('El marcador ⟦bloque {0}⟧ está repetido.', p.ph));
      seen.add(p.ph);
      return { key: `PH:${p.ph}`, block: null as Block | null, ph: p.ph };
    }
    return { key: sig(p), block: p, ph: '' };
  });
  const pairs = align(chunks.map((c) => c.key), next.map((n) => n.key));
  const match = new Map(pairs.map(([i, j]) => [j, i]));
  const items: PlanItem[] = next.map((n, j) => {
    const from = match.has(j) ? match.get(j)! : n.ph ? phIdx.get(n.ph)! : null;
    return { key: n.key, from, block: from !== null ? chunks[from].block : n.block! };
  });
  const kept = new Set(items.map((x) => x.from).filter((x) => x !== null));
  const removed = chunks.filter((_, i) => !kept.has(i));
  const total = chunks.reduce((a, c) => a + c.weight, 0);
  const noop = items.length === cur.length && items.every((x, j) => x.from === j);
  return { items, noop, removedRatio: total ? removed.reduce((a, c) => a + c.weight, 0) / total : 0, content: items.map((x) => x.block), notes };
}

/** `append`: the parsed blocks (placeholders are not allowed). */
export function parseAppend(markdown: string): Block[] {
  return parseBlocks(markdown).map((p) => {
    if (isPh(p)) throw new Error(tr('Un marcador ⟦bloque …⟧ solo se puede usar al reemplazar una página existente.'));
    if (isDb(p)) throw new Error(tr('Las tablas de bases de datos son solo de lectura: no se pueden escribir como texto. Para crear una base usa crear_base.'));
    return p;
  });
}

/**
 * Re-apply `plan` (made against `base`) on `theirs`, the page as it is now. Returns the merged content, or null when the
 * other person's change touches a block we changed or anchored on (never guess).
 */
export function mergePlan(base: Block[], plan: Plan, theirs: Block[], titleOf?: (id: string) => string | undefined): Block[] | null {
  const kb = chunksOf(base, titleOf).map((c) => c.key), kt = chunksOf(theirs, titleOf).map((c) => c.key);
  const b2t = new Map(align(kb, kt));
  const kept = new Set(plan.items.map((x) => x.from).filter((x) => x !== null));
  const del = new Set<number>();
  for (let i = 0; i < kb.length; i++) if (!kept.has(i)) { if (!b2t.has(i)) return null; del.add(b2t.get(i)!); }
  const inserts = new Map<number, Block[]>(); // after theirs[index]; -1 = at the start
  let anchor: number | null = -1;
  for (const it of plan.items) {
    if (it.from !== null) anchor = b2t.get(it.from) ?? null;
    else {
      if (anchor === null) return null;
      inserts.set(anchor, [...(inserts.get(anchor) ?? []), it.block]);
    }
  }
  const out: Block[] = [...(inserts.get(-1) ?? [])];
  theirs.forEach((b, t) => { if (!del.has(t)) out.push(b); out.push(...(inserts.get(t) ?? [])); });
  return out;
}
