import { en } from './i18n/en.ts';

/** The Spanish text is the key; every other language is a dictionary in ./i18n. To add one: copy en.ts, translate the values, add it here.
 *  Only what people see is translated. Stored values (property keys, states, group ids) stay as they are. */
export const LANGS = { es: 'Español', en: 'English' } as const;
export type Lang = keyof typeof LANGS;
export type Key = keyof typeof en;
const DICT: Record<Exclude<Lang, 'es'>, Record<Key, string>> = { en };

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && Object.hasOwn(LANGS, v);
// browser: the server writes <html lang>; Node: the server sets a per-request source; otherwise Spanish
let source = (): unknown => (globalThis as { document?: { documentElement: { lang: string } } }).document?.documentElement.lang;
export const setLangSource = (f: () => Lang) => { source = f; };
export const lang = (): Lang => { const l = source(); return isLang(l) ? l : 'es'; };

/** tr('Quitar a {0}', name) */
export function tr(key: Key, ...args: (string | number)[]): string {
  const l = lang();
  return (l === 'es' ? key : DICT[l][key] ?? key).replace(/\{(\d)\}/g, (_, i) => String(args[Number(i)] ?? ''));
}
/** Same, for text that may not be in the dictionary (names people typed). */
export const trAny = (s: string): string => (Object.hasOwn(en, s) ? tr(s as Key) : s);
