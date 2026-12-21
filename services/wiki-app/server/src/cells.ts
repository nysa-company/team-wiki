import type { CellValue, Column } from '../../shared/contract.ts';
import { HttpError } from './errors.ts';

const bad = (col: Column, why: string) => new HttpError(400, 'bad_cell', `Valor inválido en «${col.name.slice(0, 60)}»: ${why}`);
const CLEAN = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, '').trim();
const EMAIL = /^[^\s@<>"',;:()\[\]\\]+@[^\s@<>"',;:()\[\]\\]+\.[^\s@<>"',;:()\[\]\\]+$/;
const PHONE = /^\+?[0-9()\-. ]{3,30}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Checks and cleans one cell value against its column type (shape only: ids are checked against the database by the store). */
export function shapeCell(col: Column, v: CellValue): CellValue {
  if (col.type === 'formula') throw bad(col, 'las fórmulas se calculan solas');
  if (v === null) return col.type === 'files' || col.type === 'relation' || col.type === 'multiSelect' ? [] : null;
  const strs = (max: number): string[] => {
    if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !x || x.length > 100)) throw bad(col, `se esperaba una lista de máximo ${max} ids`);
    return [...new Set(v as string[])];
  };
  switch (col.type) {
    case 'title': case 'text': case 'url': case 'person':
      if (typeof v !== 'string' || v.length > 20000) throw bad(col, 'se esperaba texto');
      return v;
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(col, 'se esperaba un número');
      return v;
    case 'checkbox':
      if (typeof v !== 'boolean') throw bad(col, 'se esperaba verdadero o falso');
      return v;
    case 'date':
      if (v === '') return null;
      if (typeof v !== 'string' || !DATE.test(v)) throw bad(col, 'fecha AAAA-MM-DD');
      return v;
    case 'select':
      if (typeof v !== 'string') throw bad(col, 'se esperaba el id de una opción');
      return v || null;
    case 'multiSelect': return strs(200);
    case 'email': {
      if (typeof v !== 'string') throw bad(col, 'se esperaba un correo');
      const s = CLEAN(v);
      if (!s) return null;
      if (s.length > 254 || !EMAIL.test(s)) throw bad(col, 'correo no válido');
      return s;
    }
    case 'phone': {
      if (typeof v !== 'string') throw bad(col, 'se esperaba un teléfono');
      const s = CLEAN(v);
      if (!s) return null;
      if (!PHONE.test(s)) throw bad(col, 'teléfono no válido (solo dígitos, + ( ) - . y espacios)');
      return s;
    }
    case 'files': return strs(20);
    case 'relation': return strs(200);
    default: return v;
  }
}
