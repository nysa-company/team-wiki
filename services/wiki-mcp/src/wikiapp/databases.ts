// Database writes on wiki-app's API (create / edit structure / rows) with before-snapshots for `revertir`.
// Cells are given by column NAME and converted to the app's storage (ids, option ids, typed values).
// Snapshots go in the audit `beforeRef` as `db:` + JSON (the audit table stays append-only; no new table).
import { randomUUID } from 'node:crypto';
import type { Actor, WriteDone } from '../server/tools.ts';
import type { Block } from './markdown.ts';

export type Req = <T>(actor: Actor, method: string, path: string, body?: unknown) => Promise<T>;

// ---- Spanish tool names <-> app column/view types
export const COLUMN_TYPES = {
  titulo: 'title', texto: 'text', numero: 'number', seleccion: 'select', multiseleccion: 'multiSelect', fecha: 'date', casilla: 'checkbox',
  url: 'url', persona: 'person', correo: 'email', telefono: 'phone', archivos: 'files', relacion: 'relation', formula: 'formula',
} as const;
export const VIEW_TYPES = { tabla: 'table', tablero: 'board', galeria: 'gallery', lista: 'list' } as const;
const COLORS = ['gray', 'brown', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];

export interface Opt { id: string; value: string; color: string }
export interface Col { id: string; name: string; type: string; options?: Opt[]; [k: string]: unknown }
export interface View { id: string; name: string; type: string; groupBy?: string; [k: string]: unknown }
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
  vista?: { tipo: keyof typeof VIEW_TYPES; agruparPor?: string };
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
const list = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ') || '(ninguna)';
const mkId = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().startsWith(s);

function findCol(db: { columns: Col[] }, name: string): Col {
  const hits = db.columns.filter((c) => norm(c.name) === norm(name));
  if (hits.length > 1) throw new Error(`Hay varias columnas llamadas "${name}".`);
  if (!hits[0]) throw new Error(`No existe la columna "${name}". Columnas: ${list(db.columns.map((c) => c.name))}.`);
  return hits[0];
}

export function mkColumn(c: ColumnIn): Col {
  const type = COLUMN_TYPES[c.tipo];
  if (!type) throw new Error(`Tipo de columna desconocido: "${c.tipo}". Tipos: ${list(Object.keys(COLUMN_TYPES))}.`);
  const col: Col = { id: mkId('c'), name: c.nombre.trim(), type };
  if (!col.name) throw new Error('Toda columna necesita nombre.');
  if (c.opciones?.length && type !== 'select' && type !== 'multiSelect') throw new Error(`"${c.nombre}": solo las columnas de selección llevan opciones.`);
  if (type === 'relation') { if (!c.base) throw new Error(`"${c.nombre}": una columna de relación necesita "base" (id de la base a la que apunta).`); col.relationDb = c.base; }
  else if (c.base) throw new Error(`"${c.nombre}": solo las columnas de relación llevan "base".`);
  if (type === 'formula') { if (!c.formula?.trim()) throw new Error(`"${c.nombre}": una columna de fórmula necesita "formula".`); col.formula = c.formula.trim(); }
  else if (c.formula) throw new Error(`"${c.nombre}": solo las columnas de fórmula llevan "formula".`);
  if (type === 'select' || type === 'multiSelect') col.options = [...new Set((c.opciones ?? []).map((x) => x.trim()).filter(Boolean))].map((v, i) => ({ id: mkId('o'), value: v, color: COLORS[i % COLORS.length] }));
  return col;
}

/** Convert tool cells (by column name, friendly values) to storage cells (by column id). Adds missing options to `cols` when allowed. */
export function convertCells(cols: Col[], input: Record<string, unknown>, createOptions: boolean): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  const db = { columns: cols };
  for (const [name, v] of Object.entries(input)) {
    const col = findCol(db, name);
    const bad = (why: string) => new Error(`Columna "${col.name}" (${col.type}): ${why}.`);
    if (col.type === 'formula') throw bad('es una fórmula, no se puede escribir');
    if (v === null) { out[col.id] = null; continue; }
    switch (col.type) {
      case 'title': case 'text': case 'person':
        if (typeof v !== 'string') throw bad('se espera texto');
        out[col.id] = v; break;
      case 'url':
        if (typeof v !== 'string') throw bad('se espera una dirección web');
        out[col.id] = v; break;
      case 'email':
        if (typeof v !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) throw bad('se espera un correo válido');
        out[col.id] = v.trim(); break;
      case 'phone':
        if (typeof v !== 'string' || !/^\+?[\d\s().-]{5,25}$/.test(v.trim())) throw bad('se espera un teléfono (solo números, espacios, + ( ) - .)');
        out[col.id] = v.trim(); break;
      case 'number': {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n)) throw bad('se espera un número');
        out[col.id] = n; break;
      }
      case 'date':
        if (typeof v !== 'string' || !isDate(v)) throw bad('se espera una fecha AAAA-MM-DD');
        out[col.id] = v; break;
      case 'checkbox':
        if (typeof v !== 'boolean') throw bad('se espera true o false');
        out[col.id] = v; break;
      case 'select': case 'multiSelect': {
        const texts = col.type === 'select' ? [v] : v;
        if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) throw bad(col.type === 'select' ? 'se espera el texto de una opción' : 'se espera una lista de opciones');
        const ids = (texts as string[]).map((t) => {
          let o = (col.options ?? []).find((x) => norm(x.value) === norm(t));
          if (!o) {
            if (!createOptions) throw bad(`la opción "${t}" no existe. Opciones: ${list((col.options ?? []).map((x) => x.value))}. Usa crearOpciones: true para crearla`);
            o = { id: mkId('o'), value: t.trim(), color: COLORS[(col.options ?? []).length % COLORS.length] };
            col.options = [...(col.options ?? []), o];
          }
          return o.id;
        });
        out[col.id] = col.type === 'select' ? ids[0] : [...new Set(ids)]; break;
      }
      case 'files': case 'relation':
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw bad(col.type === 'files' ? 'se espera una lista de ids de archivo' : 'se espera una lista de ids de fila');
        out[col.id] = v as string[]; break;
      default: throw bad('tipo no soportado');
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
    return { kind: 'done', docId: db.pageId, title: db.title || 'Base sin título', summary, ...(before ? { beforeRef: encodeSnap(before) } : {}) };
  }
  async pageOf(id: string, actor: Actor) { return (await this.get(actor, id)).pageId; }
  private async patchDb(actor: Actor, id: string, version: number, body: object) {
    return this.req<Db>(actor, 'PATCH', `/api/databases/${encodeURIComponent(id)}`, { version, ...body });
  }

  async create(q: { docId: string; title: string; columns: ColumnIn[]; rows?: Record<string, unknown>[]; after?: string; actor: Actor }): Promise<WriteDone> {
    const { actor } = q;
    // validate everything before the first write
    const titles = q.columns.filter((c) => c.tipo === 'titulo');
    if (titles.length > 1) throw new Error('Solo una columna puede ser de tipo titulo.');
    const first = titles[0] ?? q.columns[0];
    if (!first) throw new Error('Indica al menos una columna.');
    const cols = [mkColumn({ ...first, tipo: 'titulo' }), ...q.columns.filter((c) => c !== first).map(mkColumn)];
    if (new Set(cols.map((c) => norm(c.name))).size !== cols.length) throw new Error('Hay columnas con el mismo nombre.');
    const rows = (q.rows ?? []).map((r) => convertCells(cols, r, false));
    const page = await this.req<{ id: string; title: string; version: number; readOnly: boolean; content: Block[] }>(actor, 'GET', `/api/pages/${encodeURIComponent(q.docId)}`);
    if (page.readOnly) throw new Error('Esa página es de solo lectura (o no tienes permiso de edición).');
    if (q.after && q.after !== 'final' && !(page.content ?? []).some((b) => b.id === q.after)) throw new Error(`No encontré el bloque "${q.after}" en la página; usa un id de ⟦bloque …⟧ o "final".`);

    const created = await this.req<Db>(actor, 'POST', '/api/databases', { pageId: q.docId });
    const fail = (e: unknown, what: string) => new Error(`La base se creó (id ${created.id}) pero ${what}: ${(e as Error).message}`);
    let db: Db;
    try { db = await this.patchDb(actor, created.id, created.version, { title: q.title, columns: cols }); } catch (e) { throw fail(e, 'no se pudieron guardar sus columnas'); }
    try {
      let prev: string | undefined;
      for (const cells of rows) prev = (await this.req<{ id: string }>(actor, 'POST', `/api/databases/${db.id}/rows`, { cells, ...(prev ? { afterId: prev } : {}) })).id;
    } catch (e) { throw fail(e, 'no se pudieron agregar todas las filas'); }

    // insert the block; one retry on a stale page version (someone saved in between)
    const block: Block = { id: randomUUID(), type: 'database', props: { databaseId: db.id }, children: [] };
    let cur = page, from = page.version;
    for (let attempt = 0; ; attempt++) {
      const content = [...(cur.content ?? [])];
      const end = !q.after || q.after === 'final';
      const at = end ? content.length : content.findIndex((b) => b.id === q.after) + 1;
      if (!end && at === 0) throw fail(new Error('el bloque de referencia ya no existe'), 'no se pudo insertar en la página');
      content.splice(at, 0, block);
      try {
        await this.req(actor, 'PATCH', `/api/pages/${encodeURIComponent(q.docId)}`, { version: cur.version, content });
        break;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || attempt) throw fail(e, 'no se pudo insertar en la página');
        cur = await this.req(actor, 'GET', `/api/pages/${encodeURIComponent(q.docId)}`);
      }
      from = cur.version;
    }
    // Undo = restore the page to the version before the block (the database stays orphaned, harmless).
    return { kind: 'done', docId: q.docId, title: page.title, summary: `base "${q.title}" creada con ${cols.length} columnas y ${rows.length} filas (id ${db.id})`, beforeRef: `app:${from}` };
  }

  async edit({ id, changes: c, actor }: { id: string; changes: Changes; actor: Actor }): Promise<WriteDone> {
    for (let attempt = 0; ; attempt++) {
      const db = await this.get(actor, id);
      if (db.readOnly) throw new Error('Esa base es de solo lectura (o no tienes permiso de edición).');
      const before: Snapshot = { k: 'base', id, title: db.title, columns: clone(db.columns), views: clone(db.views) };
      const cols = clone(db.columns), views = clone(db.views);
      const notes: string[] = [];
      for (const [de, a] of (c.renombrarColumnas ?? []).map((x) => [x.de, x.a] as const)) {
        if (!a.trim()) throw new Error('El nombre nuevo no puede estar vacío.');
        findCol({ columns: cols }, de).name = a.trim();
        notes.push(`columna "${de}" → "${a}"`);
      }
      for (const n of c.quitarColumnas ?? []) {
        const col = findCol({ columns: cols }, n);
        if (col.type === 'title') throw new Error('No se puede quitar la columna de título.');
        cols.splice(cols.indexOf(col), 1);
        for (const v of views) { // views must not point at a removed column
          if (v.groupBy === col.id) delete v.groupBy;
          if (Array.isArray(v.hidden)) v.hidden = (v.hidden as string[]).filter((x) => x !== col.id);
          if (Array.isArray(v.sort)) v.sort = (v.sort as { columnId: string }[]).filter((x) => x.columnId !== col.id);
          if (Array.isArray(v.filter)) v.filter = (v.filter as { columnId: string }[]).filter((x) => x.columnId !== col.id);
        }
        notes.push(`columna "${n}" quitada`);
      }
      for (const o of c.opciones ?? []) {
        const col = findCol({ columns: cols }, o.columna);
        if (col.type !== 'select' && col.type !== 'multiSelect') throw new Error(`"${o.columna}" no es una columna de selección.`);
        col.options ??= [];
        for (const r of o.renombrar ?? []) {
          const opt = col.options.find((x) => norm(x.value) === norm(r.de));
          if (!opt) throw new Error(`La opción "${r.de}" no existe en "${o.columna}". Opciones: ${list(col.options.map((x) => x.value))}.`);
          opt.value = r.a.trim();
        }
        for (const v of o.agregar ?? []) if (!col.options.some((x) => norm(x.value) === norm(v))) col.options.push({ id: mkId('o'), value: v.trim(), color: COLORS[col.options.length % COLORS.length] });
        notes.push(`opciones de "${o.columna}"`);
      }
      for (const n of c.agregarColumnas ?? []) {
        if (n.tipo === 'titulo') throw new Error('Ya existe la columna de título.');
        cols.push(mkColumn(n));
        notes.push(`columna "${n.nombre}" agregada`);
      }
      if (new Set(cols.map((x) => norm(x.name))).size !== cols.length) throw new Error('Quedarían columnas con el mismo nombre.');
      if (c.vista) {
        const v = views[0];
        v.type = VIEW_TYPES[c.vista.tipo];
        if (!v.type) throw new Error(`Vista desconocida: "${c.vista.tipo}". Vistas: ${list(Object.keys(VIEW_TYPES))}.`);
        // the first view is the one shown: keep its default name in step with its type ("Tabla" that shows a list misleads)
        const LABEL: Record<string, string> = { table: 'Tabla', board: 'Tablero', gallery: 'Galería', list: 'Lista' };
        if (!v.name || Object.values(LABEL).includes(v.name)) v.name = LABEL[v.type];
        if (c.vista.agruparPor) {
          const g = findCol({ columns: cols }, c.vista.agruparPor);
          if (g.type !== 'select') throw new Error(`Se agrupa por una columna de selección; "${g.name}" no lo es.`);
          v.groupBy = g.id;
        } else if (c.vista.tipo === 'tablero' && !cols.some((x) => x.id === v.groupBy)) {
          const g = cols.find((x) => x.type === 'select');
          if (!g) throw new Error('El tablero necesita una columna de selección para agrupar (agruparPor).');
          v.groupBy = g.id;
        }
        notes.push(`vista ${c.vista.tipo}`);
      }
      if (c.titulo !== undefined) notes.push(`título "${c.titulo}"`);
      if (!notes.length) throw new Error('No indicaste ningún cambio.');
      try {
        const done = await this.patchDb(actor, id, db.version, { ...(c.titulo !== undefined ? { title: c.titulo } : {}), columns: cols, views });
        return this.done(done, `base editada: ${notes.join(', ')}`, before);
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || attempt) throw e;
      }
    }
  }

  /** Run writes one by one; if one fails, undo what was done (best effort) so nothing is left half-applied and unaudited. */
  private async guarded(actor: Actor, snap: Snapshot, work: () => Promise<void>): Promise<void> {
    try { await work(); } catch (e) {
      const undone = await this.undo(actor, snap).then(() => true, () => false);
      throw new Error(`${(e as Error).message}${undone ? ' (se deshicieron los cambios parciales)' : ' (algunos cambios parciales no se pudieron deshacer; revisa la base)'}`);
    }
  }

  async addRows({ id, rows, afterId, createOptions, actor }: { id: string; rows: Record<string, unknown>[]; afterId?: string; createOptions: boolean; actor: Actor }): Promise<WriteDone> {
    const db = await this.get(actor, id);
    if (db.readOnly) throw new Error('Esa base es de solo lectura (o no tienes permiso de edición).');
    const cols = clone(db.columns);
    const cells = rows.map((r, i) => { try { return convertCells(cols, r, createOptions); } catch (e) { throw new Error(`Fila ${i + 1}: ${(e as Error).message}`); } });
    if (afterId && !db.rows.some((r) => r.id === afterId)) throw new Error(`No existe la fila "${afterId}" en esta base.`);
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
    return this.done(db, `${cells.length} fila${cells.length === 1 ? '' : 's'} agregada${cells.length === 1 ? '' : 's'} a la base`, snap);
  }

  async editRows({ id, changes, createOptions, actor }: { id: string; changes: { rowId: string; cells: Record<string, unknown> }[]; createOptions: boolean; actor: Actor }): Promise<WriteDone> {
    const db = await this.get(actor, id);
    if (db.readOnly) throw new Error('Esa base es de solo lectura (o no tienes permiso de edición).');
    if (new Set(changes.map((c) => c.rowId)).size !== changes.length) throw new Error('Una fila aparece más de una vez en cambios.');
    const cols = clone(db.columns);
    const plan = changes.map((c, i) => {
      const row = db.rows.find((r) => r.id === c.rowId);
      if (!row) throw new Error(`Cambio ${i + 1}: no existe la fila "${c.rowId}" en esta base.`);
      let cells: Record<string, Cell>;
      try { cells = convertCells(cols, c.cells, createOptions); } catch (e) { throw new Error(`Cambio ${i + 1}: ${(e as Error).message}`); }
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
    return this.done(db, `${plan.length} fila${plan.length === 1 ? '' : 's'} editada${plan.length === 1 ? '' : 's'}`, snap);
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
    if (db.readOnly) throw new Error('Esa base es de solo lectura (o no tienes permiso de edición).');
    const ids = [...new Set(rowIds)];
    for (const r of ids) if (!db.rows.some((x) => x.id === r)) throw new Error(`No existe la fila "${r}" en esta base.`);
    const snap: Snapshot = { k: 'borradas', id, rowIds: [] };
    await this.guarded(actor, snap, async () => {
      for (const r of ids) { await this.req(actor, 'DELETE', `/api/rows/${encodeURIComponent(r)}`); snap.rowIds.push(r); }
    });
    return this.done(db, `${ids.length} fila${ids.length === 1 ? '' : 's'} a la papelera (se pueden restaurar con revertir)`, snap);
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
    if (db.readOnly) throw new Error('Esa base es de solo lectura (o no tienes permiso de edición).');
    await this.undo(actor, s);
    return this.done(db, `cambio ${changeId} revertido`);
  }
}
