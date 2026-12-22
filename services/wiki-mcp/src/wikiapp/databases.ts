// Database writes on wiki-app's API (create / edit structure / rows) with before-snapshots for `revertir`.
// Cells are given by column NAME and converted to the app's storage (ids, option ids, typed values).
// Snapshots go in the audit `beforeRef` as `db:` + JSON (the audit table stays append-only; no new table).
import { randomUUID } from 'node:crypto';
import type { Actor, WriteDone } from '../server/tools.ts';
import type { Block } from './markdown.ts';
import { tr } from '../i18n.ts';

export type Req = <T>(actor: Actor, method: string, path: string, body?: unknown) => Promise<T>;

// ---- Spanish tool names <-> app column/view types
export const COLUMN_TYPES = {
  titulo: 'title', texto: 'text', numero: 'number', seleccion: 'select', multiseleccion: 'multiSelect', fecha: 'date', casilla: 'checkbox',
  url: 'url', persona: 'person', correo: 'email', telefono: 'phone', archivos: 'files', relacion: 'relation', formula: 'formula',
} as const;
export const VIEW_TYPES = { tabla: 'table', tablero: 'board', galeria: 'gallery', lista: 'list', calendario: 'calendar' } as const;
const COLORS = ['gray', 'brown', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];

export interface Opt { id: string; value: string; color: string }
export interface Col { id: string; name: string; type: string; options?: Opt[]; [k: string]: unknown }
export interface View { id: string; name: string; type: string; groupBy?: string; dateBy?: string; [k: string]: unknown }
export interface Row { id: string; cells: Record<string, unknown>; version: number }
export interface Db { id: string; pageId: string; title: string; columns: Col[]; views: View[]; rows: Row[]; version: number; readOnly: boolean }
type Cell = string | string[] | number | boolean | null;

export interface ColumnIn { nombre: string; tipo: keyof typeof COLUMN_TYPES; opciones?: string[]; /** relacion: id of the target database */ base?: string; /** formula: expression, e.g. prop("Monto") * 2 */ formula?: string }
export interface Changes {
  titulo?: string;
  agregarColumnas?: ColumnIn[];
  renombrarColumnas?: { de: string; a: string }[];
  quitarColumnas?: string[];
  opciones?: { columna: string; agregar?: string[]; renombrar?: { de: string; a: string }[] }[];
  vista?: { tipo: keyof typeof VIEW_TYPES; agruparPor?: string; fecha?: string };
}

/** What `revertir` needs to undo one database write. */
export type Snapshot =
  | { k: 'base'; id: string; title: string; columns: Col[]; views: View[] }
  | { k: 'creadas'; id: string; rowIds: string[] }
  | { k: 'editadas'; id: string; rows: { id: string; cells: Record<string, unknown> }[] }
  | { k: 'borradas'; id: string; rowIds: string[] };
export const SNAP = 'db:';
export const encodeSnap = (s: Snapshot) => SNAP + JSON.stringify(s);
export const decodeSnap = (ref: string): Snapshot => JSON.parse(ref.slice(SNAP.length));

/** Methods the tools need; implemented by WikiAppBackend.db (the fake backend has none). */
export interface DatabaseBackend {
  /** Page that holds the database (lock key + audit doc). */
  pageOf(id: string, actor: Actor): Promise<string>;
  create(q: { docId: string; title: string; columns: ColumnIn[]; rows?: Record<string, unknown>[]; after?: string; actor: Actor }): Promise<WriteDone>;
  edit(q: { id: string; changes: Changes; actor: Actor }): Promise<WriteDone>;
  addRows(q: { id: string; rows: Record<string, unknown>[]; afterId?: string; createOptions: boolean; actor: Actor }): Promise<WriteDone>;
  editRows(q: { id: string; changes: { rowId: string; cells: Record<string, unknown> }[]; createOptions: boolean; actor: Actor }): Promise<WriteDone>;
  deleteRows(q: { id: string; rowIds: string[]; actor: Actor }): Promise<WriteDone>;
  revert(q: { snapshot: Snapshot; actor: Actor; changeId: string }): Promise<WriteDone>;
}

const norm = (s: string) => s.trim().toLowerCase();
const list = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ') || tr('(ninguna)');
const mkId = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().startsWith(s);

function findCol(db: { columns: Col[] }, name: string): Col {
  const hits = db.columns.filter((c) => norm(c.name) === norm(name));
  if (hits.length > 1) throw new Error(tr('Hay varias columnas llamadas "{0}".', name));
  if (!hits[0]) throw new Error(tr('No existe la columna "{0}". Columnas: {1}.', name, list(db.columns.map((c) => c.name))));
  return hits[0];
}

export function mkColumn(c: ColumnIn): Col {
  const type = COLUMN_TYPES[c.tipo];
  if (!type) throw new Error(tr('Tipo de columna desconocido: "{0}". Tipos: {1}.', c.tipo, list(Object.keys(COLUMN_TYPES))));
  const col: Col = { id: mkId('c'), name: c.nombre.trim(), type };
  if (!col.name) throw new Error(tr('Toda columna necesita nombre.'));
  if (c.opciones?.length && type !== 'select' && type !== 'multiSelect') throw new Error(tr('"{0}": solo las columnas de selección llevan opciones.', c.nombre));
  if (type === 'relation') { if (!c.base) throw new Error(tr('"{0}": una columna de relación necesita "base" (id de la base a la que apunta).', c.nombre)); col.relationDb = c.base; }
  else if (c.base) throw new Error(tr('"{0}": solo las columnas de relación llevan "base".', c.nombre));
  if (type === 'formula') { if (!c.formula?.trim()) throw new Error(tr('"{0}": una columna de fórmula necesita "formula".', c.nombre)); col.formula = c.formula.trim(); }
  else if (c.formula) throw new Error(tr('"{0}": solo las columnas de fórmula llevan "formula".', c.nombre));
  if (type === 'select' || type === 'multiSelect') col.options = [...new Set((c.opciones ?? []).map((x) => x.trim()).filter(Boolean))].map((v, i) => ({ id: mkId('o'), value: v, color: COLORS[i % COLORS.length] }));
  return col;
}

/** Convert tool cells (by column name, friendly values) to storage cells (by column id). Adds missing options to `cols` when allowed. */
export function convertCells(cols: Col[], input: Record<string, unknown>, createOptions: boolean): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  const db = { columns: cols };
  for (const [name, v] of Object.entries(input)) {
    const col = findCol(db, name);
    const bad = (why: string) => new Error(tr('Columna "{0}" ({1}): {2}.', col.name, col.type, why));
    if (col.type === 'formula') throw bad(tr('es una fórmula, no se puede escribir'));
    if (v === null) { out[col.id] = null; continue; }
    switch (col.type) {
      case 'title': case 'text': case 'person':
        if (typeof v !== 'string') throw bad(tr('se espera texto'));
        out[col.id] = v; break;
      case 'url':
        if (typeof v !== 'string') throw bad(tr('se espera una dirección web'));
        out[col.id] = v; break;
      case 'email':
        if (typeof v !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) throw bad(tr('se espera un correo válido'));
        out[col.id] = v.trim(); break;
      case 'phone':
        if (typeof v !== 'string' || !/^\+?[\d\s().-]{5,25}$/.test(v.trim())) throw bad(tr('se espera un teléfono (solo números, espacios, + ( ) - .)'));
        out[col.id] = v.trim(); break;
      case 'number': {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(tr('se espera un número'));
        out[col.id] = n; break;
      }
      case 'date':
        if (typeof v !== 'string' || !isDate(v)) throw bad(tr('se espera una fecha AAAA-MM-DD'));
        out[col.id] = v; break;
      case 'checkbox':
        if (typeof v !== 'boolean') throw bad(tr('se espera true o false'));
        out[col.id] = v; break;
      case 'select': case 'multiSelect': {
        const texts = col.type === 'select' ? [v] : v;
        if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) throw bad(col.type === 'select' ? tr('se espera el texto de una opción') : tr('se espera una lista de opciones'));
        const ids = (texts as string[]).map((t) => {
          let o = (col.options ?? []).find((x) => norm(x.value) === norm(t));
          if (!o) {
            if (!createOptions) throw bad(tr('la opción "{0}" no existe. Opciones: {1}. Usa crearOpciones: true para crearla', t, list((col.options ?? []).map((x) => x.value))));
            o = { id: mkId('o'), value: t.trim(), color: COLORS[(col.options ?? []).length % COLORS.length] };
            col.options = [...(col.options ?? []), o];
          }
          return o.id;
        });
        out[col.id] = col.type === 'select' ? ids[0] : [...new Set(ids)]; break;
      }
      case 'files': case 'relation':
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw bad(col.type === 'files' ? tr('se espera una lista de ids de archivo') : tr('se espera una lista de ids de fila'));
        out[col.id] = v as string[]; break;
      default: throw bad(tr('tipo no soportado'));
    }
  }
  return out;
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

export class DatabaseOps implements DatabaseBackend {
  private req: Req;
  constructor(req: Req) { this.req = req; }
  private get = (actor: Actor, id: string) => this.req<Db>(actor, 'GET', `/api/databases/${encodeURIComponent(id)}`);
  private done(db: { pageId: string; title: string }, summary: string, before?: Snapshot): WriteDone {
    return { kind: 'done', docId: db.pageId, title: db.title || tr('Base sin título'), summary, ...(before ? { beforeRef: encodeSnap(before) } : {}) };
  }
  async pageOf(id: string, actor: Actor) { return (await this.get(actor, id)).pageId; }
  private async patchDb(actor: Actor, id: string, version: number, body: object) {
    return this.req<Db>(actor, 'PATCH', `/api/databases/${encodeURIComponent(id)}`, { version, ...body });
  }

  async create(q: { docId: string; title: string; columns: ColumnIn[]; rows?: Record<string, unknown>[]; after?: string; actor: Actor }): Promise<WriteDone> {
    const { actor } = q;
    // validate everything before the first write
    const titles = q.columns.filter((c) => c.tipo === 'titulo');
    if (titles.length > 1) throw new Error(tr('Solo una columna puede ser de tipo titulo.'));
    const first = titles[0] ?? q.columns[0];
    if (!first) throw new Error(tr('Indica al menos una columna.'));
    const cols = [mkColumn({ ...first, tipo: 'titulo' }), ...q.columns.filter((c) => c !== first).map(mkColumn)];
    if (new Set(cols.map((c) => norm(c.name))).size !== cols.length) throw new Error(tr('Hay columnas con el mismo nombre.'));
    const rows = (q.rows ?? []).map((r) => convertCells(cols, r, false));
    const page = await this.req<{ id: string; title: string; version: number; readOnly: boolean; content: Block[] }>(actor, 'GET', `/api/pages/${encodeURIComponent(q.docId)}`);
    if (page.readOnly) throw new Error(tr('Esa página es de solo lectura (o no tienes permiso de edición).'));
    if (q.after && q.after !== 'final' && !(page.content ?? []).some((b) => b.id === q.after)) throw new Error(tr('No encontré el bloque "{0}" en la página; usa un id de ⟦bloque …⟧ o "final".', q.after));

    const created = await this.req<Db>(actor, 'POST', '/api/databases', { pageId: q.docId });
    const fail = (e: unknown, what: string) => new Error(tr('La base se creó (id {0}) pero {1}: {2}', created.id, what, (e as Error).message));
    let db: Db;
    try { db = await this.patchDb(actor, created.id, created.version, { title: q.title, columns: cols }); } catch (e) { throw fail(e, tr('no se pudieron guardar sus columnas')); }
    try {
      let prev: string | undefined;
      for (const cells of rows) prev = (await this.req<{ id: string }>(actor, 'POST', `/api/databases/${db.id}/rows`, { cells, ...(prev ? { afterId: prev } : {}) })).id;
    } catch (e) { throw fail(e, tr('no se pudieron agregar todas las filas')); }

    // insert the block; one retry on a stale page version (someone saved in between)
    const block: Block = { id: randomUUID(), type: 'database', props: { databaseId: db.id }, children: [] };
    let cur = page, from = page.version;
    for (let attempt = 0; ; attempt++) {
      const content = [...(cur.content ?? [])];
      const end = !q.after || q.after === 'final';
      const at = end ? content.length : content.findIndex((b) => b.id === q.after) + 1;
      if (!end && at === 0) throw fail(new Error(tr('el bloque de referencia ya no existe')), tr('no se pudo insertar en la página'));
      content.splice(at, 0, block);
      try {
        await this.req(actor, 'PATCH', `/api/pages/${encodeURIComponent(q.docId)}`, { version: cur.version, content });
        break;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || attempt) throw fail(e, tr('no se pudo insertar en la página'));
        cur = await this.req(actor, 'GET', `/api/pages/${encodeURIComponent(q.docId)}`);
      }
      from = cur.version;
    }
    // Undo = restore the page to the version before the block (the database stays orphaned, harmless).
    return { kind: 'done', docId: q.docId, title: page.title, summary: tr('base "{0}" creada con {1} columnas y {2} filas (id {3})', q.title, cols.length, rows.length, db.id), beforeRef: `app:${from}` };
  }

  async edit({ id, changes: c, actor }: { id: string; changes: Changes; actor: Actor }): Promise<WriteDone> {
    for (let attempt = 0; ; attempt++) {
      const db = await this.get(actor, id);
      if (db.readOnly) throw new Error(tr('Esa base es de solo lectura (o no tienes permiso de edición).'));
      const before: Snapshot = { k: 'base', id, title: db.title, columns: clone(db.columns), views: clone(db.views) };
      const cols = clone(db.columns), views = clone(db.views);
      const notes: string[] = [];
      for (const [de, a] of (c.renombrarColumnas ?? []).map((x) => [x.de, x.a] as const)) {
        if (!a.trim()) throw new Error(tr('El nombre nuevo no puede estar vacío.'));
        findCol({ columns: cols }, de).name = a.trim();
        notes.push(tr('columna "{0}" → "{1}"', de, a));
      }
      for (const n of c.quitarColumnas ?? []) {
        const col = findCol({ columns: cols }, n);
        if (col.type === 'title') throw new Error(tr('No se puede quitar la columna de título.'));
        cols.splice(cols.indexOf(col), 1);
        for (const v of views) { // views must not point at a removed column
          if (v.groupBy === col.id) delete v.groupBy;
          if (v.dateBy === col.id) delete v.dateBy;
          if (v.calc) delete (v.calc as Record<string, unknown>)[col.id];
          if (Array.isArray(v.hidden)) v.hidden = (v.hidden as string[]).filter((x) => x !== col.id);
          if (Array.isArray(v.sort)) v.sort = (v.sort as { columnId: string }[]).filter((x) => x.columnId !== col.id);
          if (Array.isArray(v.filter)) v.filter = (v.filter as { columnId: string }[]).filter((x) => x.columnId !== col.id);
        }
        notes.push(tr('columna "{0}" quitada', n));
      }
      for (const o of c.opciones ?? []) {
        const col = findCol({ columns: cols }, o.columna);
        if (col.type !== 'select' && col.type !== 'multiSelect') throw new Error(tr('"{0}" no es una columna de selección.', o.columna));
        col.options ??= [];
        for (const r of o.renombrar ?? []) {
          const opt = col.options.find((x) => norm(x.value) === norm(r.de));
          if (!opt) throw new Error(tr('La opción "{0}" no existe en "{1}". Opciones: {2}.', r.de, o.columna, list(col.options.map((x) => x.value))));
          opt.value = r.a.trim();
        }
        for (const v of o.agregar ?? []) if (!col.options.some((x) => norm(x.value) === norm(v))) col.options.push({ id: mkId('o'), value: v.trim(), color: COLORS[col.options.length % COLORS.length] });
        notes.push(tr('opciones de "{0}"', o.columna));
      }
      for (const n of c.agregarColumnas ?? []) {
        if (n.tipo === 'titulo') throw new Error(tr('Ya existe la columna de título.'));
        cols.push(mkColumn(n));
        notes.push(tr('columna "{0}" agregada', n.nombre));
      }
      if (new Set(cols.map((x) => norm(x.name))).size !== cols.length) throw new Error(tr('Quedarían columnas con el mismo nombre.'));
      if (c.vista) {
        const v = views[0];
        v.type = VIEW_TYPES[c.vista.tipo];
        if (!v.type) throw new Error(tr('Vista desconocida: "{0}". Vistas: {1}.', c.vista.tipo, list(Object.keys(VIEW_TYPES))));
        // the first view is the one shown: keep its default name in step with its type ("Tabla" that shows a list misleads)
        const DEFAULTS = ['Tabla', 'Tablero', 'Galería', 'Lista', 'Calendario', 'Table', 'Board', 'Gallery', 'List', 'Calendar'];
        const LABEL: Record<string, string> = { table: tr('Tabla'), board: tr('Tablero'), gallery: tr('Galería'), list: tr('Lista'), calendar: tr('Calendario') };
        if (!v.name || DEFAULTS.includes(v.name)) v.name = LABEL[v.type];
        if (c.vista.agruparPor) {
          const g = findCol({ columns: cols }, c.vista.agruparPor);
          if (g.type !== 'select') throw new Error(tr('Se agrupa por una columna de selección; "{0}" no lo es.', g.name));
          v.groupBy = g.id;
        } else if (c.vista.tipo === 'tablero' && !cols.some((x) => x.id === v.groupBy)) {
          const g = cols.find((x) => x.type === 'select');
          if (!g) throw new Error(tr('El tablero necesita una columna de selección para agrupar (agruparPor).'));
          v.groupBy = g.id;
        }
        if (c.vista.fecha) {
          const d = findCol({ columns: cols }, c.vista.fecha);
          if (d.type !== 'date') throw new Error(tr('El calendario usa una columna de fecha; "{0}" no lo es.', d.name));
          v.dateBy = d.id;
        } else if (c.vista.tipo === 'calendario' && !cols.some((x) => x.id === v.dateBy)) {
          const d = cols.find((x) => x.type === 'date');
          if (!d) throw new Error(tr('El calendario necesita una columna de fecha (fecha).'));
          v.dateBy = d.id;
        }
        notes.push(tr('vista {0}', c.vista.tipo));
      }
      if (c.titulo !== undefined) notes.push(tr('título "{0}"', c.titulo));
      if (!notes.length) throw new Error(tr('No indicaste ningún cambio.'));
      try {
        const done = await this.patchDb(actor, id, db.version, { ...(c.titulo !== undefined ? { title: c.titulo } : {}), columns: cols, views });
        return this.done(done, tr('base editada: {0}', notes.join(', ')), before);
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || attempt) throw e;
      }
    }
  }

  /** Run writes one by one; if one fails, undo what was done (best effort) so nothing is left half-applied and unaudited. */
  private async guarded(actor: Actor, snap: Snapshot, work: () => Promise<void>): Promise<void> {
    try { await work(); } catch (e) {
      const undone = await this.undo(actor, snap).then(() => true, () => false);
      throw new Error(`${(e as Error).message}${undone ? tr(' (se deshicieron los cambios parciales)') : tr(' (algunos cambios parciales no se pudieron deshacer; revisa la base)')}`);
    }
  }

  async addRows({ id, rows, afterId, createOptions, actor }: { id: string; rows: Record<string, unknown>[]; afterId?: string; createOptions: boolean; actor: Actor }): Promise<WriteDone> {
    const db = await this.get(actor, id);
    if (db.readOnly) throw new Error(tr('Esa base es de solo lectura (o no tienes permiso de edición).'));
    const cols = clone(db.columns);
    const cells = rows.map((r, i) => { try { return convertCells(cols, r, createOptions); } catch (e) { throw new Error(tr('Fila {0}: {1}', i + 1, (e as Error).message)); } });
    if (afterId && !db.rows.some((r) => r.id === afterId)) throw new Error(tr('No existe la fila "{0}" en esta base.', afterId));
    const snap: Snapshot = { k: 'creadas', id, rowIds: [] };
    await this.guarded(actor, snap, async () => {
      if (JSON.stringify(cols) !== JSON.stringify(db.columns)) await this.patchDb(actor, id, db.version, { columns: cols }); // new select options
      let prev = afterId;
      for (const c of cells) {
        const r = await this.req<{ id: string }>(actor, 'POST', `/api/databases/${encodeURIComponent(id)}/rows`, { cells: c, ...(prev ? { afterId: prev } : {}) });
        snap.rowIds.push(r.id);
        prev = r.id;
      }
    });
    return this.done(db, tr('{0} fila{1} agregada{2} a la base', cells.length, cells.length === 1 ? '' : 's', cells.length === 1 ? '' : 's'), snap);
  }

  async editRows({ id, changes, createOptions, actor }: { id: string; changes: { rowId: string; cells: Record<string, unknown> }[]; createOptions: boolean; actor: Actor }): Promise<WriteDone> {
    const db = await this.get(actor, id);
    if (db.readOnly) throw new Error(tr('Esa base es de solo lectura (o no tienes permiso de edición).'));
    if (new Set(changes.map((c) => c.rowId)).size !== changes.length) throw new Error(tr('Una fila aparece más de una vez en cambios.'));
    const cols = clone(db.columns);
    const plan = changes.map((c, i) => {
      const row = db.rows.find((r) => r.id === c.rowId);
      if (!row) throw new Error(tr('Cambio {0}: no existe la fila "{1}" en esta base.', i + 1, c.rowId));
      let cells: Record<string, Cell>;
      try { cells = convertCells(cols, c.cells, createOptions); } catch (e) { throw new Error(tr('Cambio {0}: {1}', i + 1, (e as Error).message)); }
      const prior: Record<string, unknown> = {};
      for (const k of Object.keys(cells)) prior[k] = row.cells[k] ?? null; // absent before = empty again on revert
      return { row, cells, prior };
    });
    const snap: Snapshot = { k: 'editadas', id, rows: [] };
    await this.guarded(actor, snap, async () => {
      if (JSON.stringify(cols) !== JSON.stringify(db.columns)) await this.patchDb(actor, id, db.version, { columns: cols });
      for (const p of plan) {
        await this.patchRow(actor, id, p.row, p.cells);
        snap.rows.push({ id: p.row.id, cells: p.prior });
      }
    });
    return this.done(db, tr('{0} fila{1} editada{2}', plan.length, plan.length === 1 ? '' : 's', plan.length === 1 ? '' : 's'), snap);
  }

  /** PATCH a row with its known version; on 409 retry once with the version the app reports. */
  private async patchRow(actor: Actor, dbId: string, row: Row, cells: Record<string, unknown>) {
    const go = (version: number) => this.req<Row>(actor, 'PATCH', `/api/rows/${encodeURIComponent(row.id)}`, { version, cells });
    try { return await go(row.version); } catch (e) {
      if ((e as { status?: number }).status !== 409) throw e;
      const cur = (await this.get(actor, dbId)).rows.find((r) => r.id === row.id);
      if (!cur) throw e;
      return go(cur.version);
    }
  }

  async deleteRows({ id, rowIds, actor }: { id: string; rowIds: string[]; actor: Actor }): Promise<WriteDone> {
    const db = await this.get(actor, id);
    if (db.readOnly) throw new Error(tr('Esa base es de solo lectura (o no tienes permiso de edición).'));
    const ids = [...new Set(rowIds)];
    for (const r of ids) if (!db.rows.some((x) => x.id === r)) throw new Error(tr('No existe la fila "{0}" en esta base.', r));
    const snap: Snapshot = { k: 'borradas', id, rowIds: [] };
    await this.guarded(actor, snap, async () => {
      for (const r of ids) { await this.req(actor, 'DELETE', `/api/rows/${encodeURIComponent(r)}`); snap.rowIds.push(r); }
    });
    return this.done(db, tr('{0} fila{1} a la papelera (se pueden restaurar con revertir)', ids.length, ids.length === 1 ? '' : 's'), snap);
  }

  /** Apply a snapshot's inverse. Tolerates rows that vanished meanwhile. */
  private async undo(actor: Actor, s: Snapshot): Promise<void> {
    const ignore404 = (e: unknown) => { if ((e as { status?: number }).status !== 404) throw e; };
    if (s.k === 'base') {
      const db = await this.get(actor, s.id);
      await this.patchDb(actor, s.id, db.version, { title: s.title, columns: s.columns, views: s.views });
    } else if (s.k === 'creadas') {
      for (const r of s.rowIds) await this.req(actor, 'DELETE', `/api/rows/${encodeURIComponent(r)}`).catch(ignore404);
    } else if (s.k === 'borradas') {
      for (const r of s.rowIds) await this.req(actor, 'POST', `/api/rows/${encodeURIComponent(r)}/restore`).catch(ignore404);
    } else {
      const db = await this.get(actor, s.id);
      for (const r of s.rows) {
        const cur = db.rows.find((x) => x.id === r.id);
        if (cur) await this.patchRow(actor, s.id, cur, r.cells);
      }
    }
  }

  async revert({ snapshot: s, actor, changeId }: { snapshot: Snapshot; actor: Actor; changeId: string }): Promise<WriteDone> {
    const db = await this.get(actor, s.id);
    if (db.readOnly) throw new Error(tr('Esa base es de solo lectura (o no tienes permiso de edición).'));
    await this.undo(actor, s);
    return this.done(db, tr('cambio {0} revertido', changeId));
  }
}
