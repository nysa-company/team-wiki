import { en } from './i18n/en.ts';

/** Same idea as wiki-app/shared/i18n.ts (this service deploys on its own): the Spanish text is the key.
 *  One language for the whole service, from DEFAULT_LANG. Tool names, argument names and the markdown markers are not translated: clients and saved prompts rely on them. */
export type Key = keyof typeof en;
const lang = process.env.DEFAULT_LANG || 'en';
if (lang !== 'es' && lang !== 'en') throw new Error('DEFAULT_LANG must be one of: es, en');
export const LANG: 'es' | 'en' = lang;

export function tr(key: Key, ...args: (string | number)[]): string {
  return (LANG === 'es' ? key : en[key]).replace(/\{(\d)\}/g, (_, i) => String(args[Number(i)] ?? ''));
}
