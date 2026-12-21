/** lowercase, accents removed, but ñ stays (año ≠ ano); same as the server's fold */
export const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/n\u0303/g, '\u00f1').replace(/[\u0300-\u036f]/g, '');
/** same plural-tolerant stem the server searches with */
export const stemWord = (w: string): string => (w.length >= 6 && w.endsWith('es') ? w.slice(0, -2) : w.length >= 4 && w.endsWith('s') ? w.slice(0, -1) : w);
