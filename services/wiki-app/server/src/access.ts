import type { Access, Grant, Level } from '../../shared/contract.ts';
import { tr } from '../../shared/i18n.ts';

export const LEVELS: Level[] = ['none', 'view', 'edit', 'full'];
export const rank = (l: Level) => LEVELS.indexOf(l);
export const atLeast = (l: Level, min: Level) => rank(l) >= rank(min);

/** Like today before page access existed: everyone in the organization reads, the Editores group edits. */
export const DEFAULT_ACCESS: Access = { everyone: 'view', grants: [{ type: 'group', id: 'editores', level: 'edit' }] };

export interface Who { email: string; isAdmin: boolean; groups: ReadonlySet<string> }

/** The highest level `who` gets from one Access (admins: always full). */
export function levelIn(a: Access, who: Who): Level {
  if (who.isAdmin) return 'full';
  let best = a.everyone;
  for (const g of a.grants) {
    const mine = g.type === 'user' ? g.id === who.email : who.groups.has(g.id);
    if (mine && rank(g.level) > rank(best)) best = g.level;
  }
  return best;
}

/** chain = the `access` of the page, its parent, grandparent… (self first). The nearest one set decides, else the default. */
export const effective = (chain: (Access | null)[], def: Access): Access => chain.find((x) => x) ?? def;
export const levelOf = (chain: (Access | null)[], def: Access, who: Who): Level => levelIn(effective(chain, def), who);

/** Valid levels, at most 200 grants, one per person/group (the last one wins), emails lowercased. Throws a message. */
export function cleanAccess(raw: unknown): Access {
  const a = raw as { everyone?: unknown; grants?: unknown };
  const isLevel = (x: unknown): x is Level => typeof x === 'string' && (LEVELS as string[]).includes(x);
  if (!a || typeof a !== 'object' || !isLevel(a.everyone) || !Array.isArray(a.grants) || a.grants.length > 200) throw new Error(tr('Acceso inválido'));
  const by = new Map<string, Grant>();
  for (const g of a.grants as Grant[]) {
    if (!g || (g.type !== 'user' && g.type !== 'group') || typeof g.id !== 'string' || !g.id.trim() || !isLevel(g.level)) throw new Error(tr('Permiso inválido'));
    const id = g.type === 'user' ? g.id.trim().toLowerCase() : g.id.trim();
    by.set(`${g.type}:${id}`, { type: g.type, id, level: g.level });
  }
  return { everyone: a.everyone, grants: [...by.values()] };
}
