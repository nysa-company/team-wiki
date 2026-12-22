import { useCallback, useEffect, useRef, useState } from 'react';
import type { Block, CellValue, Column, ColumnType, Database, DbView, Row, SelectOption } from '../../shared/contract.ts';
import { ApiError, createRow, createRows, deleteRow, deleteRows, getDatabase, moveRow, patchDatabase, patchRow } from './api';
import { convertValue, nextColor } from './dbutil';
import { CONFLICT_TEXT, Saver, hideToast, norm, retryOnExpired, showToast, uid } from './store';
import { tr } from '../../shared/i18n.ts';

export type DbPatch = { title?: string; columns?: Column[]; views?: DbView[]; defaultTemplate?: string | null };

const allRows = (d: Database) => [...d.rows, ...d.templates];
const mapRow = (d: Database, id: string, f: (r: Row) => Row): Database => ({ ...d, rows: d.rows.map((r) => (r.id === id ? f(r) : r)), templates: d.templates.map((r) => (r.id === id ? f(r) : r)) });

// The same database can be on screen twice (its own block and a linked view): when one saves, the others save what they have and reload.
const peers = new Map<string, Set<() => void>>();

const without = (calc: DbView['calc'], id: string) => calc && Object.fromEntries(Object.entries(calc).filter(([k]) => k !== id));

export function useDb(id: string) {
  const [db, setDb] = useState<Database | null>(null);
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const ref = useRef<Database | null>(null);
  const dbSaver = useRef<Saver | null>(null);
  const rowSavers = useRef(new Map<string, Saver>());
  const contentCache = useRef(new Map<string, Block[]>());
  /** cell ids edited since the last successful save, per row: only these are sent, so a save never overwrites a teammate's other cells */
  const dirty = useRef(new Map<string, Set<string>>());
  const set = useCallback((f: (d: Database) => Database) => { setDb((d) => { if (!d) return d; const n = f(d); ref.current = n; return n; }); }, []);

  const reload = useCallback(() => setEpoch((e) => e + 1), []);
  const changed = useCallback(() => { for (const f of peers.get(id) ?? []) if (f !== reload) f(); }, [id, reload]);
  useEffect(() => { const s = peers.get(id) ?? new Set(); peers.set(id, s.add(reload)); return () => { s.delete(reload); }; }, [id, reload]);
  const savers = () => [dbSaver.current, ...rowSavers.current.values()].filter((s): s is Saver => !!s);
  const onConflict = useCallback(() => { showToast(CONFLICT_TEXT, { label: tr('Recargar'), run: hideToast }); reload(); }, [reload]);

  useEffect(() => {
    let live = true;
    const fresh = async () => {
      for (let i = 0; ; i++) {
        await Promise.all(savers().map((s) => s.flush()));
        const d = await getDatabase(id);
        if (i >= 2 || !savers().some((s) => s.dirty)) return d; // edited while it was loading: save that first
      }
    };
    fresh().then((d) => {
      if (!live) return;
      rowSavers.current.forEach((s) => s.dispose()); rowSavers.current.clear(); contentCache.current.clear(); dbSaver.current?.dispose();
      ref.current = d; setDb(d);
      // What the server held for each key when we last saw it. A conflict only counts if somebody else changed a key we are saving
      // (two people editing different things, like a filter and a new option, both win).
      const canon = (v: unknown) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
      const base: Record<string, string> = { title: canon(d.title), columns: canon(d.columns), views: canon(d.views), defaultTemplate: canon(d.defaultTemplate) };
      const sent = (patch: Record<string, unknown>, r: Database) => { for (const k of Object.keys(patch)) base[k] = canon(r[k as keyof Database]); return r; };
      const send = async (patch: Record<string, unknown>, version: number, ka: boolean) => {
        try { return sent(patch, await patchDatabase(id, { version, ...patch }, ka)); } catch (e) {
          const cur = e instanceof ApiError && e.conflict ? (e.body?.current as Database | undefined) : undefined;
          if (!cur || Object.keys(patch).some((k) => canon(cur[k as keyof Database]) !== base[k])) throw e;
          // keep the old version on purpose: our copy lacks their change, so the next save must go through this check again
          return { ...sent(patch, await patchDatabase(id, { version: cur.version, ...patch }, ka)), version };
        }
      };
      dbSaver.current = new Saver(send, d.version, (st) => { if (st === 'saved') changed(); }, onConflict, 600);
    }).catch(() => live && setFailed(true));
    return () => { live = false; };
  }, [id, epoch, onConflict, changed]);
  useEffect(() => () => { dbSaver.current?.dispose(); rowSavers.current.forEach((s) => s.dispose()); }, []);

  const updateDb = useCallback((p: DbPatch) => { set((d) => ({ ...d, ...p })); dbSaver.current?.queue(p as Record<string, unknown>); }, [set]);

  const saverFor = (rowId: string) => {
    let s = rowSavers.current.get(rowId);
    if (!s) {
      const row = allRows(ref.current!).find((r) => r.id === rowId)!;
      // A cells/icon-only conflict is not a real one (cells merge per column on the server): retry on top of the newer version. Body edits still conflict.
      const send = async (patch: Record<string, unknown>, version: number, ka: boolean) => {
        try { return await patchRow(rowId, { version, ...patch }, ka); } catch (e) {
          const cur = e instanceof ApiError && e.conflict && !('content' in patch) ? (e.body?.current as Row | undefined)?.version : undefined;
          if (!cur) throw e;
          return patchRow(rowId, { version: cur, ...patch }, ka);
        }
      };
      s = new Saver(send, row.version, (st) => { if (st === 'saved') { dirty.current.delete(rowId); changed(); } }, onConflict, 500);
      rowSavers.current.set(rowId, s);
    }
    return s;
  };
  const setCell = useCallback((rowId: string, colId: string, v: CellValue) => {
    set((d) => mapRow(d, rowId, (r) => ({ ...r, cells: { ...r.cells, [colId]: v } })));
    let keys = dirty.current.get(rowId); if (!keys) dirty.current.set(rowId, (keys = new Set()));
    keys.add(colId);
    saverFor(rowId).queue({ cells: () => { const cells = allRows(ref.current!).find((r) => r.id === rowId)!.cells; return Object.fromEntries([...dirty.current.get(rowId) ?? []].map((k) => [k, cells[k] ?? null])); } });
  }, [set]); // eslint-disable-line react-hooks/exhaustive-deps
  /** remember name/type of files just uploaded (the server sends them with the database on the next load) */
  const addFiles = useCallback((m: Record<string, { name: string; type: string }>) => set((d) => ({ ...d, files: { ...d.files, ...m } })), [set]);
  const setRowIcon = useCallback((rowId: string, icon: string) => {
    set((d) => mapRow(d, rowId, (r) => ({ ...r, icon })));
    saverFor(rowId).queue({ icon });
  }, [set]); // eslint-disable-line react-hooks/exhaustive-deps
  const queueContent = useCallback((rowId: string, get: () => Block[]) => {
    saverFor(rowId).queue({ content: () => { const c = get(); contentCache.current.set(rowId, c); return c; } });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const flushRow = useCallback((rowId: string) => { void rowSavers.current.get(rowId)?.flush(); }, []);
  const rowContent = (r: Row) => contentCache.current.get(r.id) ?? r.content;

  /** templateId: undefined = the database's default one, null = blank */
  const addRow = useCallback(async (cells: Record<string, CellValue> = {}, afterId?: string | null, templateId: string | null | undefined = ref.current?.defaultTemplate) => {
    if (templateId) await rowSavers.current.get(templateId)?.flush();
    const row = await retryOnExpired(() => createRow(id, { cells, afterId, ...(templateId ? { templateId } : {}) }));
    set((d) => {
      const rows = [...d.rows]; const i = afterId ? rows.findIndex((r) => r.id === afterId) : -1;
      rows.splice(i >= 0 ? i + 1 : rows.length, 0, row); return { ...d, rows };
    });
    changed();
    return row;
  }, [id, set, changed]);
  const addTemplate = useCallback(async () => {
    const t = await retryOnExpired(() => createRow(id, { template: true }));
    set((d) => ({ ...d, templates: [...d.templates, t] }));
    return t;
  }, [id, set]);
  const removeTemplate = useCallback(async (tid: string) => {
    const s = rowSavers.current.get(tid); if (s) { s.stopped = true; s.dispose(); rowSavers.current.delete(tid); }
    set((d) => ({ ...d, templates: d.templates.filter((t) => t.id !== tid), defaultTemplate: d.defaultTemplate === tid ? null : d.defaultTemplate }));
    await dbSaver.current?.flush(); // a pending «use always» must not land after the delete
    await retryOnExpired(() => deleteRow(tid));
    reload();
  }, [id, set, reload]); // eslint-disable-line react-hooks/exhaustive-deps
  /** CSV: new properties and options are saved first, then all the rows at once */
  const importRows = useCallback(async (columns: Column[], rows: Row['cells'][]) => {
    updateDb({ columns }); await dbSaver.current!.flush();
    if (dbSaver.current!.dirty) throw new Error('not saved');
    const { ids } = await retryOnExpired(() => createRows(id, rows));
    reload(); changed();
    return () => retryOnExpired(() => deleteRows(id, ids)).then(() => { reload(); changed(); });
  }, [id, updateDb, reload, changed]);
  const removeRow = useCallback(async (rowId: string) => {
    const cur = ref.current!; const i = cur.rows.findIndex((r) => r.id === rowId); const row = cur.rows[i];
    const body = contentCache.current.get(rowId) ?? row?.content ?? [];
    const s = rowSavers.current.get(rowId); if (s) { s.stopped = true; s.dispose(); rowSavers.current.delete(rowId); } // an edit still queued for a deleted row would 404 and retry forever
    set((d) => ({ ...d, rows: d.rows.filter((r) => r.id !== rowId) }));
    await retryOnExpired(() => deleteRow(rowId)); changed();
    if (!row) return;
    // no trash for rows: offer to put it back (same cells, icon and body, same place; it gets a new id)
    showToast(tr('Fila eliminada'), { label: tr('Deshacer'), ms: 10000, run: () => {
      hideToast();
      const make = (afterId?: string | null) => retryOnExpired(() => createRow(id, { cells: row.cells, afterId }));
      void (i > 0 ? make(cur.rows[i - 1].id).catch(() => make()) : make(null)).then(async (n) => {
        if (row.icon || body.length) await retryOnExpired(() => patchRow(n.id, { version: n.version, icon: row.icon, content: body }));
        reload(); changed();
      });
    } });
  }, [id, set, reload, changed]);
  /** put rowId right after afterId (null = first). Optimistic; reload on failure. */
  const move = useCallback(async (rowId: string, afterId: string | null) => {
    set((d) => {
      const row = d.rows.find((r) => r.id === rowId); if (!row) return d;
      const rows = d.rows.filter((r) => r.id !== rowId); const i = afterId ? rows.findIndex((r) => r.id === afterId) : -1;
      rows.splice(i + 1, 0, row); return { ...d, rows };
    });
    try { await retryOnExpired(() => moveRow(rowId, afterId)); changed(); } catch { reload(); }
  }, [set, reload, changed]);
  const createOption = useCallback((col: Column, value: string): SelectOption => {
    const opt: SelectOption = { id: uid(), value, color: nextColor(ref.current!.columns.find((c) => c.id === col.id) ?? col) };
    updateDb({ columns: ref.current!.columns.map((c) => (c.id === col.id ? { ...c, options: [...(c.options ?? []), opt] } : c)) });
    return opt;
  }, [updateDb]);

  /** change a column's type, converting the stored values where that makes sense (text → select makes options, number → text keeps the digits…) */
  const changeType = useCallback((col: Column, type: ColumnType) => {
    const cur = ref.current!; const from = cur.columns.find((c) => c.id === col.id); if (!from || from.type === type) return;
    const options = [...(from.options ?? [])];
    const optFor = (label: string) => {
      let o = options.find((x) => norm(x.value) === norm(label));
      if (!o) { o = { id: uid(), value: label, color: nextColor({ ...from, options }) }; options.push(o); }
      return o.id;
    };
    const changes: [string, CellValue][] = [];
    for (const r of allRows(cur)) { const nv = convertValue(from, type, r.cells[from.id], optFor); if (nv !== undefined) changes.push([r.id, nv]); }
    const sel = type === 'select' || type === 'multiSelect';
    // filters on this column were written for the old type
    updateDb({ columns: cur.columns.map((c) => (c.id === from.id ? { ...c, type, ...(sel ? { options } : {}) } : c)), views: cur.views.map((v) => ({ ...v, filter: v.filter?.filter((f) => f.columnId !== from.id), calc: without(v.calc, from.id), dateBy: v.dateBy === from.id ? undefined : v.dateBy })) });
    for (const [id, nv] of changes) setCell(id, from.id, nv);
  }, [updateDb, setCell]);

  /** delete a column; its values stay in the rows, so "Deshacer" brings the whole thing back */
  const removeColumn = useCallback((col: Column) => {
    const cur = ref.current!; const at = cur.columns.findIndex((c) => c.id === col.id); if (at < 1) return;
    updateDb({ columns: cur.columns.filter((c) => c.id !== col.id), views: cur.views.map((v) => ({ ...v, sort: v.sort?.filter((s) => s.columnId !== col.id), filter: v.filter?.filter((f) => f.columnId !== col.id), hidden: v.hidden?.filter((h) => h !== col.id), groupBy: v.groupBy === col.id ? undefined : v.groupBy, dateBy: v.dateBy === col.id ? undefined : v.dateBy, calc: without(v.calc, col.id) })) });
    showToast(tr('Propiedad «{0}» eliminada', col.name), { label: tr('Deshacer'), ms: 10000, run: () => {
      hideToast();
      const now = ref.current!; if (now.columns.some((c) => c.id === col.id)) return;
      const columns = [...now.columns]; columns.splice(Math.min(at, columns.length), 0, cur.columns[at]);
      updateDb({ columns });
    } });
  }, [updateDb]);

  /** rename/recolor (patch) or delete (null) an option; deleting also clears it from the rows */
  const editOption = useCallback((col: Column, optId: string, patch: Partial<SelectOption> | null) => {
    const cur = ref.current!;
    const columns = cur.columns.map((c) => (c.id !== col.id ? c : { ...c, options: (c.options ?? []).flatMap((o) => (o.id !== optId ? [o] : patch ? [{ ...o, ...patch }] : [])) }));
    // a filter that points at a deleted option would hide every row
    updateDb(patch ? { columns } : { columns, views: cur.views.map((v) => ({ ...v, filter: v.filter?.map((f) => (f.columnId === col.id && f.value === optId ? { ...f, value: '' } : f)) })) });
    if (!patch) {
      for (const r of allRows(cur)) {
        const v = r.cells[col.id];
        if (v === optId) setCell(r.id, col.id, null);
        else if (Array.isArray(v) && v.includes(optId)) setCell(r.id, col.id, v.filter((x) => x !== optId));
      }
    }
  }, [updateDb, setCell]);

  return { db, failed, changeType, removeColumn, editOption, reload, updateDb, addFiles, setCell, setRowIcon, queueContent, flushRow, rowContent, addRow, addTemplate, removeTemplate, importRows, removeRow, move, createOption };
}
export type DbApi = ReturnType<typeof useDb>;
