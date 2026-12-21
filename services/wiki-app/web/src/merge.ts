import type { Block } from '../../shared/contract.ts';

// Three-way merge used when a page save gets 409 (someone else saved first). Pure: no editor, no network.
// Top-level blocks are matched by id; a block is one unit (two edits inside the same block are a true conflict).

type WithId = Block & { id: string };
const DEFAULT_PROPS = new Set(['default', 'left']); // BlockNote fills these in; a block written by the API may omit them
/** Comparable form of a block: ignores ids (also nested), key order (Postgres jsonb reorders keys), default-valued props,
 *  and empty arrays/objects (blocks written through the API, e.g. by wiki-mcp, omit `children: []`, `props: {}`, `styles: {}`). */
export const sig = (b: unknown) => JSON.stringify(b, (k, v) => {
  if (k === 'id') return undefined;
  if (k && Array.isArray(v) && !v.length) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const e = Object.entries(v).filter(([, x]) => !(k === 'props' && DEFAULT_PROPS.has(x as string)) && x !== undefined);
  return k && !e.length ? undefined : Object.fromEntries(e.sort(([x], [y]) => (x < y ? -1 : 1)));
});
const rid = () => Math.random().toString(36).slice(2, 10);

/** Gives every top-level block an id. A block whose id `prior` does not know (id-less, or an id another client made up for the same loaded content) takes the id of an identical, unclaimed block in `prior`. */
export function withIds(blocks: Block[], prior: Block[] = []): WithId[] {
  const free = prior.filter((p) => !blocks.some((b) => b.id === p.id));
  return blocks.map((b) => {
    if (b.id && prior.some((p) => p.id === b.id)) return b as WithId;
    const i = free.findIndex((f) => sig(f) === sig(b));
    return { ...b, id: i >= 0 ? free.splice(i, 1)[0].id! : b.id ?? rid() } as WithId;
  });
}

/** Merged block list, or null when the same block changed on both sides (or changed here and was deleted there). */
export function mergeBlocks(base: WithId[], local: WithId[], server: WithId[]): WithId[] | null {
  const B = new Map(base.map((b) => [b.id, b])), L = new Map(local.map((b) => [b.id, b])), S = new Set(server.map((b) => b.id));
  const out: WithId[] = [];
  for (const s of server) {
    const b = B.get(s.id), l = L.get(s.id);
    if (!b) out.push(s);
    else if (!l) { if (sig(s) !== sig(b)) return null; } // deleted here: fine only if untouched there
    else {
      const lc = sig(l) !== sig(b), sc = sig(s) !== sig(b);
      if (lc && sc && sig(l) !== sig(s)) return null;
      out.push(lc ? l : s);
    }
  }
  for (const b of base) { const l = L.get(b.id); if (!S.has(b.id) && l && sig(l) !== sig(b)) return null; } // deleted there, edited here
  let anchor: string | null = null; // new local blocks go right after the local block that precedes them
  for (const l of local) {
    if (!B.has(l.id) && !S.has(l.id)) out.splice(anchor ? out.findIndex((x) => x.id === anchor) + 1 : 0, 0, l);
    if (out.some((x) => x.id === l.id)) anchor = l.id;
  }
  return out;
}

/** One field (title, icon, a prop): the side that changed wins; null if both changed to different values. */
export function mergeValue<T>(base: T, local: T, server: T): { v: T } | null {
  const eq = (a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);
  if (eq(local, base)) return { v: server };
  if (eq(server, base) || eq(server, local)) return { v: local };
  return null;
}

type Props = Record<string, string | undefined>;
export function mergeProps<P extends Props>(base: P, local: P, server: P): P | null {
  const out: Props = {};
  for (const k of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(server)])) {
    const m = mergeValue(base[k], local[k], server[k]);
    if (!m) return null;
    if (m.v !== undefined) out[k] = m.v;
  }
  return out as P;
}
