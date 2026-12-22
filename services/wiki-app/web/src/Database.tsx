import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { DndContext, DragOverlay, PointerSensor, pointerWithin, rectIntersection, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import type { Block, Calc, Column, ColumnType, Database, DatabaseSummary, DbView, Row } from '../../shared/contract.ts';
import { CellChip, CellEditor, Tag, type CellCtx } from './Cells';
import { CalendarView, dateColOf } from './Calendar';
import { CSV_MAX_ROWS, csvText, decodeCsv, parseCsv, planImport, toCsv, type CsvPlan } from './csv';
import { CALC_LABEL, NEW_TYPES, TYPE_ICON, TYPE_LABEL, applyView, calcText, calcsFor, cellTitle, formulaValue, isEmpty, optOf, relTitles } from './dbutil';
import { ApiError, listDatabases } from './api';
import { useDbEnv } from './relEnv';
import { formulaText } from '../../shared/formula.ts';
import { Peek } from './Peek';
import { hideToast, lookupPage, navigateTo, showToast, uid } from './store';
import { useDb, type DbApi } from './useDb';
import { Popover } from './ui';
import { tr } from '../../shared/i18n.ts';

/** Like Notion: title and tabs stay on the ~700px text column, and only the table/board scroller reaches out to the page's
 *  whole width, padded so its content starts where the text starts (CSS reads --db-out-l/--db-out-r). Not on phones. */
function useBreakout(el: HTMLElement | null) {
  useLayoutEffect(() => {
    const main = el?.closest('.n-page') && el.closest('.n-main');
    if (!el || !main) return;
    const fit = () => {
      el.style.removeProperty('--db-out-l'); el.style.removeProperty('--db-out-r');
      if (window.innerWidth <= 820) return;
      const m = main.getBoundingClientRect(), r = el.getBoundingClientRect();
      const left = m.left + 40, right = m.right - 40;
      if (right - left <= r.width + 1) return;
      el.style.setProperty('--db-out-l', `${Math.max(0, r.left - left)}px`); el.style.setProperty('--db-out-r', `${Math.max(0, right - r.right)}px`);
    };
    fit();
    const ro = new ResizeObserver(fit); ro.observe(main); ro.observe(el.closest('.n-page')!); // the page itself changes width with «Ancho completo»
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, [el]);
}

/** Views that belong to the page showing the database, not to the database. */
export interface Linked { views: DbView[]; editable: boolean; setViews: (v: DbView[]) => void }
function linkApi(api: DbApi, linked?: Linked): DbApi {
  if (!linked || !api.db) return api;
  const set = (v: DbView[]) => { if (linked.editable) linked.setViews(v); };
  // filters written for the old type or a deleted option
  const unfilter = (id: string) => set(linked.views.map((v) => ({ ...v, filter: v.filter?.filter((f) => f.columnId !== id) })));
  return {
    ...api, db: { ...api.db, views: linked.views },
    updateDb: ({ views, ...rest }) => { if (views) set(views); if (Object.values(rest).some((x) => x !== undefined) && !api.db!.readOnly) api.updateDb(rest); },
    changeType: (c, t) => { api.changeType(c, t); if (linked.views.some((v) => v.filter?.some((f) => f.columnId === c.id))) unfilter(c.id); },
  };
}

const onScreen = new Map<string, object[]>(); // a row opens once even if its database is on the page twice

export function DatabaseView({ databaseId, linked }: { databaseId: string; linked?: Linked }) {
  const api = linkApi(useDb(databaseId), linked);
  const self = useRef({}).current;
  useLayoutEffect(() => { const l = onScreen.get(databaseId) ?? []; l.push(self); onScreen.set(databaseId, l); return () => { l.splice(l.indexOf(self), 1); }; }, [databaseId, self]);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useBreakout(root);
  const { db } = api;
  const env = useDbEnv(db);
  const [viewId, setViewId] = useState<string | null>(null);
  // the open row lives in the URL (?row=…): copying the address of an open peek gives a link to that row
  const [sp, setSp] = useSearchParams();
  const openRow = sp.get('row');
  const setOpenRow = (id: string | null) => setSp((p) => { const n = new URLSearchParams(p); if (id) n.set('row', id); else n.delete('row'); return n; }, { replace: true });
  const [pinned, setPinned] = useState<Set<string>>(() => new Set());
  if (api.failed) return <div ref={setRoot} className="n-db n-faint">{linked ? tr('No tienes acceso a esta base de datos o ya no existe.') : tr('No se pudo cargar la base de datos.')}</div>;
  if (!db) return <div ref={setRoot} className="n-db"><div className="n-skel" style={{ height: 80 }} /></div>;
  const readOnly = db.readOnly, viewsRO = linked ? !linked.editable : readOnly;
  const view = db.views.find((v) => v.id === viewId) ?? db.views[0];
  const ctx: CellCtx = { readOnly, setCell: api.setCell, createOption: api.createOption, editOption: api.editOption, env, pageId: db.pageId, addFiles: api.addFiles, db };
  const rows = applyView(db, view, pinned, env);
  const pin = (id: string) => setPinned((s) => new Set(s).add(id));
  const row = openRow && onScreen.get(databaseId)?.[0] === self ? db.rows.find((r) => r.id === openRow) ?? db.templates.find((r) => r.id === openRow) : undefined;
  const updateView = (p: Partial<DbView>) => api.updateDb({ views: db.views.map((v) => (v.id === view.id ? { ...v, ...p } : v)) });

  return (
    <div ref={setRoot} className="n-db" data-testid="database">
      {linked ? <a className="n-db-title n-db-src" href={`/p/${db.pageId}`} title={tr('Ir a la base de datos original')} onClick={(e) => { e.preventDefault(); navigateTo(`/p/${db.pageId}`); }}>↗ {db.title || lookupPage(db.pageId)?.item.title || tr('Sin título')}</a>
        : readOnly ? (db.title && <div className="n-db-title n-db-title-ro">{db.title}</div>) : <input className="n-db-title" aria-label={tr('Título de la base de datos')} placeholder={tr('Base de datos sin título')} value={db.title} onChange={(e) => api.updateDb({ title: e.target.value })} />}
      <Tabs db={db} view={view} readOnly={viewsRO} api={api} setViewId={setViewId} updateView={updateView} rows={rows} ctx={ctx} onOpen={setOpenRow} pin={pin} />
      {view.type === 'table' ? <TableView db={db} view={view} rows={rows} api={api} ctx={ctx} readOnly={readOnly} onOpen={setOpenRow} pin={pin} updateView={updateView} />
        : view.type === 'board' ? <BoardView db={db} view={view} rows={rows} api={api} ctx={ctx} readOnly={readOnly} onOpen={setOpenRow} pin={pin} updateView={updateView} />
        : view.type === 'calendar' ? <CalendarView db={db} view={view} rows={rows} api={api} ctx={ctx} readOnly={readOnly} onOpen={setOpenRow} pin={pin} updateView={updateView} />
        : <CardsView db={db} view={view} rows={rows} api={api} ctx={ctx} readOnly={readOnly} onOpen={setOpenRow} pin={pin} updateView={updateView} />}
      {row && <Peek db={db} row={row} api={api} ctx={ctx} readOnly={readOnly} onClose={() => { api.flushRow(row.id); setOpenRow(null); }} />}
    </div>
  );
}

// ───────── «Nuevo» and its templates ─────────
function NewButton({ db, api, onOpen, pin, rows, view }: Pick<ViewProps, 'db' | 'api' | 'onOpen' | 'pin' | 'rows' | 'view'>) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const add = async (templateId?: string | null) => { setOpen(false); const r = await api.addRow({}, rows.length && !view.sort?.length ? rows[rows.length - 1].id : undefined, templateId); pin(r.id); onOpen(r.id); };
  const name = (t: Row) => `${t.icon ? `${t.icon} ` : ''}${cellTitle(db, t) || tr('Plantilla sin nombre')}`;
  const isDef = (t: Row) => db.defaultTemplate === t.id;
  return <span className="n-newbtn">
    <button type="button" onClick={() => void add()}>{tr('Nuevo')}</button>
    <button ref={btn} type="button" aria-label={tr('Plantillas')} title={tr('Plantillas')} onClick={() => setOpen(true)}>▾</button>
    {open && <Popover anchor={btn.current} onClose={() => setOpen(false)} className="n-menu" align="right" width={300}>
      <div className="n-menu-h">{tr('Plantillas para esta base')}</div>
      {db.templates.map((t) => <div key={t.id} className="n-tpl">
        <button className="n-menu-item" onClick={() => void add(t.id)}><span>{name(t)}</span></button>
        <button className="n-iconbtn" aria-label={isDef(t) ? tr('Dejar de usar siempre {0}', name(t)) : tr('Usar siempre {0}', name(t))} title={isDef(t) ? tr('Dejar de usar siempre') : tr('Usar siempre')} onClick={() => api.updateDb({ defaultTemplate: isDef(t) ? null : t.id })}>{isDef(t) ? '★' : '☆'}</button>
        <button className="n-iconbtn" aria-label={tr('Editar plantilla {0}', name(t))} title={tr('Editar')} onClick={() => { setOpen(false); onOpen(t.id); }}>✎</button>
        <button className="n-iconbtn" aria-label={tr('Eliminar plantilla {0}', name(t))} title={tr('Eliminar')} onClick={() => { if (confirm(tr('¿Eliminar la plantilla «{0}»? Las filas creadas con ella se quedan.', name(t)))) void api.removeTemplate(t.id); }}>×</button>
      </div>)}
      <button className="n-menu-item" onClick={() => void add(null)}>{tr('Vacía')}</button>
      <button className="n-menu-item" onClick={() => { setOpen(false); void api.addTemplate().then((t) => onOpen(t.id)); }}>{tr('＋ Nueva plantilla')}</button>
    </Popover>}
  </span>;
}

// ───────── CSV ─────────
function MoreMenu({ db, view, rows, api, ctx }: Pick<ViewProps, 'db' | 'view' | 'rows' | 'api' | 'ctx'>) {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<CsvPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const save = () => {
    const cols = db.columns.filter((c) => c.type === 'title' || !view.hidden?.includes(c.id));
    const url = URL.createObjectURL(new Blob([toCsv([cols.map((c) => c.name), ...rows.map((r) => cols.map((c) => csvText(db, ctx.env, r, c)))])], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = `${(db.title || lookupPage(db.pageId)?.item.title || 'tabla').replace(/[\\/:*?"<>|]/g, ' ').trim()}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); setOpen(false);
  };
  const pick = async (f?: File) => {
    if (!f) return;
    const table = parseCsv(decodeCsv(await f.arrayBuffer()));
    if (table.length < 2) return showToast(tr('El archivo no tiene filas.'));
    if (table.length - 1 > CSV_MAX_ROWS) return showToast(tr('El archivo tiene {0} filas; el máximo por importación es {1}.', table.length - 1, CSV_MAX_ROWS));
    setPlan(planImport(db, table, uid));
  };
  const run = async () => {
    setBusy(true);
    try {
      const undo = await api.importRows(plan!.columns, plan!.rows); const n = plan!.rows.length;
      setPlan(null); showToast(n === 1 ? tr('Se importó 1 fila') : tr('Se importaron {0} filas', n), { label: tr('Deshacer'), ms: 15000, run: () => { hideToast(); void undo(); } });
    } catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo importar el archivo.')); }
    setBusy(false);
  };
  const line = (label: string, xs: string[]) => xs.length > 0 && <p><b>{label}</b> {xs.join(', ')}</p>;
  return <>
    <button ref={btn} className="n-db-tool" aria-label={tr('Importar o exportar')} title={tr('Importar o exportar')} onClick={() => setOpen(true)}>···</button>
    {!db.readOnly && <input ref={file} type="file" accept=".csv,text/csv" hidden data-testid="csv-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void pick(f); }} />}
    {open && <Popover anchor={btn.current} onClose={() => setOpen(false)} className="n-menu" align="right">
      {!db.readOnly && <button className="n-menu-item" onClick={() => { setOpen(false); file.current!.click(); }}>{tr('Importar CSV')}</button>}
      <button className="n-menu-item" onClick={save}>{tr('Exportar esta vista a CSV')}</button>
    </Popover>}
    {plan && <Popover anchor={btn.current} onClose={() => !busy && setPlan(null)} className="n-csv" align="right" width={320}>
      <div className="n-csv-h">{plan.rows.length === 1 ? tr('Importar 1 fila') : tr('Importar {0} filas', plan.rows.length)}</div>
      {line(tr('Van a:'), plan.matched)}{line(tr('Propiedades nuevas, como texto:'), plan.added)}{line(tr('No se importan:'), plan.skipped)}
      {plan.lost > 0 && <p className="n-csv-warn">{plan.lost === 1 ? tr('1 valor no corresponde al tipo de su columna y quedará vacío.') : tr('{0} valores no corresponden al tipo de su columna y quedarán vacíos.', plan.lost)}</p>}
      <p className="n-faint">{tr('Se agregan al final. Las filas que ya están no cambian.')}</p>
      <div className="n-csv-b"><button className="n-btn-plain" disabled={busy} onClick={() => setPlan(null)}>{tr('Cancelar')}</button><button className="n-btn-primary" disabled={busy} onClick={() => void run()}>{busy ? tr('Importando…') : tr('Importar')}</button></div>
    </Popover>}
  </>;
}

// ───────── tabs + toolbar ─────────
const VIEW_ICON: Record<DbView['type'], string> = { table: '▦', board: '▥', gallery: '▣', list: '☰', calendar: '▤' };
const VIEW_NAME: Record<DbView['type'], string> = { table: tr('Tabla'), board: tr('Tablero'), gallery: tr('Galería'), list: tr('Lista'), calendar: tr('Calendario') };
function Tabs({ db, view, readOnly, api, setViewId, updateView, rows, ctx, onOpen, pin }: ViewProps & { setViewId: (id: string) => void }) {
  const [add, setAdd] = useState(false);
  const [tabMenu, setTabMenu] = useState(false);
  const [pop, setPop] = useState<'filter' | 'sort' | 'props' | null>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  const popBtn = useRef<HTMLButtonElement | null>(null);
  const addView = (type: DbView['type']) => {
    let columns = db.columns; let groupBy = db.columns.find((c) => c.type === 'select')?.id;
    if (type === 'board' && !groupBy && !db.readOnly) { const c: Column = { id: uid(), name: tr('Estado'), type: 'select', options: [] }; columns = [...columns, c]; groupBy = c.id; }
    const v: DbView = { id: uid(), name: VIEW_NAME[type], type, ...(type === 'board' ? { groupBy } : type === 'calendar' ? { dateBy: db.columns.find((c) => c.type === 'date')?.id } : {}) };
    api.updateDb({ columns, views: [...db.views, v] }); setViewId(v.id); setAdd(false);
  };
  const nFilter = view.filter?.length ?? 0, nSort = view.sort?.length ?? 0;
  const open = (p: 'filter' | 'sort' | 'props') => (e: React.MouseEvent<HTMLButtonElement>) => { popBtn.current = e.currentTarget; setPop(p); };
  return (
    <div className="n-db-tabs" role="tablist">
      {db.views.map((v) => (
        <button key={v.id} role="tab" aria-selected={v.id === view.id} ref={v.id === view.id ? activeTab : undefined} className={`n-db-tab${v.id === view.id ? ' on' : ''}`}
          onClick={() => { if (v.id === view.id && !readOnly) setTabMenu(true); else setViewId(v.id); }}>
          <span className="n-faint">{VIEW_ICON[v.type]}</span>{v.name}
        </button>
      ))}
      {!readOnly && <button ref={addBtn} className="n-iconbtn" aria-label={tr('Agregar vista')} onClick={() => setAdd(true)}>＋</button>}
      <span className="n-db-spacer" />
      <button className={`n-db-tool${nFilter ? ' on' : ''}`} aria-label={tr('Filtro{0}', nFilter ? ` (${nFilter})` : '')} title={tr('Filtro')} onClick={open('filter')}><svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden><path d="M1.5 3h13l-5 6v4.5l-3-1.5V9z" /></svg></button>
      <button className={`n-db-tool${nSort ? ' on' : ''}`} aria-label={tr('Ordenar{0}', nSort ? ` (${nSort})` : '')} title={tr('Ordenar')} onClick={open('sort')}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 13V3M2.5 5.5 5 3l2.5 2.5M11 3v10M8.5 10.5 11 13l2.5-2.5" /></svg></button>
      <button className="n-db-tool" aria-label={tr('Propiedades')} title={tr('Propiedades')} onClick={open('props')}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><path d="M2 4h12M2 8h12M2 12h12" /><circle cx="10" cy="4" r="1.6" fill="#fff" /><circle cx="5.5" cy="8" r="1.6" fill="#fff" /><circle cx="9" cy="12" r="1.6" fill="#fff" /></svg></button>
      <MoreMenu db={db} view={view} rows={rows} api={api} ctx={ctx} />
      {!db.readOnly && <NewButton db={db} api={api} onOpen={onOpen} pin={pin} rows={rows} view={view} />}
      {add && <Popover anchor={addBtn.current} onClose={() => setAdd(false)} className="n-menu">
        <div className="n-menu-h">{tr('Nueva vista')}</div>
        {(['table', 'board', 'gallery', 'list', 'calendar'] as const).map((t) => <button key={t} className="n-menu-item" onClick={() => addView(t)}>{VIEW_ICON[t]} {VIEW_NAME[t]}</button>)}
      </Popover>}
      {tabMenu && <Popover anchor={activeTab.current} onClose={() => setTabMenu(false)} className="n-menu" width={220}>
        <input className="n-input" autoFocus aria-label={tr('Nombre de la vista')} value={view.name} onChange={(e) => updateView({ name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && setTabMenu(false)} />
        {db.views.length > 1 && <button className="n-menu-item" onClick={() => { api.updateDb({ views: db.views.filter((v) => v.id !== view.id) }); setTabMenu(false); }}>{tr('Eliminar vista')}</button>}
      </Popover>}
      {pop === 'filter' && <FilterPop db={db} view={view} anchor={popBtn.current} onClose={() => setPop(null)} updateView={updateView} readOnly={readOnly} />}
      {pop === 'sort' && <SortPop db={db} view={view} anchor={popBtn.current} onClose={() => setPop(null)} updateView={updateView} readOnly={readOnly} />}
      {pop === 'props' && <Popover anchor={popBtn.current} onClose={() => setPop(null)} className="n-menu" width={240}>
        {view.type === 'board' && !readOnly && <>
          <div className="n-menu-h">{tr('Agrupar por')}</div>
          <select className="n-input" aria-label={tr('Agrupar por')} value={view.groupBy ?? ''} onChange={(e) => updateView({ groupBy: e.target.value })}>
            {db.columns.filter((c) => c.type === 'select').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </>}
        {view.type === 'calendar' && !readOnly && <>
          <div className="n-menu-h">{tr('Mostrar por')}</div>
          <select className="n-input" aria-label={tr('Mostrar por')} value={dateColOf(db, view)?.id ?? ''} onChange={(e) => updateView({ dateBy: e.target.value })}>
            {db.columns.filter((c) => c.type === 'date').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </>}
        <div className="n-menu-h">{tr('Propiedades visibles')}</div>
        {db.columns.filter((c) => c.type !== 'title').map((c) => {
          const hidden = view.hidden?.includes(c.id);
          return <label key={c.id} className="n-menu-item"><input type="checkbox" disabled={readOnly} checked={!hidden} onChange={() => updateView({ hidden: hidden ? view.hidden!.filter((h) => h !== c.id) : [...(view.hidden ?? []), c.id] })} /> {TYPE_ICON[c.type]} {c.name}</label>;
        })}
      </Popover>}
    </div>
  );
}

const OPS: { v: NonNullable<DbView['filter']>[number]['op']; l: string }[] = [{ v: 'contains', l: tr('contiene') }, { v: 'is', l: tr('es') }, { v: 'isEmpty', l: tr('está vacío') }, { v: 'isNotEmpty', l: tr('no está vacío') }];

function FilterPop({ db, view, anchor, onClose, updateView, readOnly }: { db: Database; view: DbView; anchor: HTMLElement | null; onClose: () => void; updateView: (p: Partial<DbView>) => void; readOnly: boolean }) {
  const rules = view.filter ?? [];
  const set = (i: number, p: Partial<(typeof rules)[number]>) => updateView({ filter: rules.map((r, j) => (j === i ? { ...r, ...p } : r)) });
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-menu n-rules" align="right" width={440}>
      {rules.length === 0 && <div className="n-empty">{tr('Sin filtros')}</div>}
      {rules.map((r, i) => {
        const col = db.columns.find((c) => c.id === r.columnId);
        const needsVal = r.op === 'contains' || r.op === 'is';
        return (
          <div className="n-rule" key={i}>
            <select aria-label={tr('Columna')} value={r.columnId} disabled={readOnly} onChange={(e) => { const nc = db.columns.find((c) => c.id === e.target.value); set(i, { columnId: e.target.value, value: '', ...(nc?.type === 'checkbox' && r.op === 'contains' ? { op: 'is' as const } : {}) }); }}>{db.columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            <select aria-label={tr('Condición')} value={r.op} disabled={readOnly} onChange={(e) => set(i, { op: e.target.value as typeof r.op })}>{OPS.filter((o) => col?.type !== 'checkbox' || o.v !== 'contains').map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}</select>
            {needsVal && (col && (col.type === 'select' || col.type === 'multiSelect') && r.op === 'is'
              ? <select aria-label={tr('Valor')} value={r.value ?? ''} disabled={readOnly} onChange={(e) => set(i, { value: e.target.value })}><option value="">—</option>{col.options?.map((o) => <option key={o.id} value={o.id}>{o.value}</option>)}</select>
              : col?.type === 'checkbox'
                ? <select aria-label={tr('Valor')} value={r.value === 'false' ? 'false' : 'true'} disabled={readOnly} onChange={(e) => set(i, { value: e.target.value })}><option value="true">{tr('Marcada')}</option><option value="false">{tr('Sin marcar')}</option></select>
                : <input className="n-input" aria-label={tr('Valor')} type={col?.type === 'date' && r.op === 'is' ? 'date' : 'text'} value={r.value ?? ''} disabled={readOnly} onChange={(e) => set(i, { value: e.target.value })} />)}
            {!readOnly && <button className="n-iconbtn" aria-label={tr('Quitar filtro')} onClick={() => updateView({ filter: rules.filter((_, j) => j !== i) })}>×</button>}
          </div>
        );
      })}
      {!readOnly && <button className="n-menu-item" onClick={() => updateView({ filter: [...rules, { columnId: db.columns[0].id, op: 'contains', value: '' }] })}>{tr('＋ Agregar filtro')}</button>}
    </Popover>
  );
}

function SortPop({ db, view, anchor, onClose, updateView, readOnly }: { db: Database; view: DbView; anchor: HTMLElement | null; onClose: () => void; updateView: (p: Partial<DbView>) => void; readOnly: boolean }) {
  const rules = view.sort ?? [];
  const set = (i: number, p: Partial<(typeof rules)[number]>) => updateView({ sort: rules.map((r, j) => (j === i ? { ...r, ...p } : r)) });
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-menu n-rules" align="right" width={360}>
      {rules.length === 0 && <div className="n-empty">{tr('Sin orden')}</div>}
      {rules.map((r, i) => (
        <div className="n-rule" key={i}>
          <select aria-label={tr('Columna')} value={r.columnId} disabled={readOnly} onChange={(e) => set(i, { columnId: e.target.value })}>{db.columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <select aria-label={tr('Dirección')} value={r.dir} disabled={readOnly} onChange={(e) => set(i, { dir: e.target.value as 'asc' | 'desc' })}><option value="asc">{tr('Ascendente')}</option><option value="desc">{tr('Descendente')}</option></select>
          {!readOnly && <button className="n-iconbtn" aria-label={tr('Quitar orden')} onClick={() => updateView({ sort: rules.filter((_, j) => j !== i) })}>×</button>}
        </div>
      ))}
      {!readOnly && <button className="n-menu-item" onClick={() => updateView({ sort: [...rules, { columnId: db.columns[0].id, dir: 'asc' }] })}>{tr('＋ Agregar orden')}</button>}
    </Popover>
  );
}

// ───────── table ─────────
export type ViewProps = { db: Database; view: DbView; rows: Row[]; api: DbApi; ctx: CellCtx; readOnly: boolean; onOpen: (id: string) => void; pin: (id: string) => void; updateView: (p: Partial<DbView>) => void };

/** The header row stays under the top bar while the PAGE scrolls. The table lives in a box that scrolls sideways (which breaks CSS `position: sticky` for the page), so the head is moved with a transform instead. */
const TOP_BAR = 44;
function useStickyHead(table: React.RefObject<HTMLTableElement | null>) {
  useEffect(() => {
    let raf = 0;
    const run = () => {
      raf = 0;
      const t = table.current; const head = t?.tHead; if (!t || !head) return;
      const top = t.getBoundingClientRect().top;
      const max = t.offsetHeight - head.offsetHeight - 40; // never leaves the table
      const y = Math.max(0, Math.min(TOP_BAR - top, max));
      head.style.transform = y > 0 ? `translateY(${y}px)` : '';
      head.classList.toggle('n-stuck', y > 0);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(run); };
    window.addEventListener('scroll', on, { passive: true }); window.addEventListener('resize', on);
    run();
    return () => { window.removeEventListener('scroll', on); window.removeEventListener('resize', on); if (raf) cancelAnimationFrame(raf); };
  }, [table]);
}

function TableView({ db, view, rows, api, ctx, readOnly, onOpen, pin, updateView }: ViewProps) {
  const cols = db.columns.filter((c) => c.type === 'title' || !view.hidden?.includes(c.id));
  const [live, setLive] = useState<Record<string, number>>({});
  const [menuCol, setMenuCol] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const thRefs = useRef<Record<string, HTMLElement | null>>({});
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const sorted = !!view.sort?.length;
  const tableRef = useRef<HTMLTableElement>(null);
  useStickyHead(tableRef);
  const minW = (c: Column) => (c.type === 'date' ? 120 : 60);
  const width = (c: Column) => Math.max(minW(c), live[c.id] ?? c.width ?? (c.type === 'title' ? 260 : c.type === 'date' ? 140 : 180));
  const total = cols.reduce((s, c) => s + width(c), 0);

  const startResize = (e: React.PointerEvent, c: Column) => {
    e.preventDefault(); e.stopPropagation();
    const x0 = e.clientX, w0 = width(c); let w = w0;
    const mv = (ev: PointerEvent) => { w = Math.max(minW(c), Math.round(w0 + ev.clientX - x0)); setLive((l) => ({ ...l, [c.id]: w })); };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); setLive((l) => { const { [c.id]: _, ...rest } = l; return rest; }); if (w !== w0) api.updateDb({ columns: db.columns.map((x) => (x.id === c.id ? { ...x, width: w } : x)) }); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  const addColumn = (type: ColumnType) => {
    const base = TYPE_LABEL[type]; let name = base; let n = 2; while (db.columns.some((c) => c.name === name)) name = `${base} ${n++}`;
    const col: Column = { id: uid(), name, type, ...(type === 'select' || type === 'multiSelect' ? { options: [] } : {}) };
    api.updateDb({ columns: [...db.columns, col] }); setAddOpen(false); setMenuCol(col.id);
  };
  const newRow = async () => {
    const r = await api.addRow({}, rows.length && !sorted ? rows[rows.length - 1].id : undefined);
    pin(r.id);
    setTimeout(() => (document.querySelector(`[data-row="${r.id}"] textarea`) as HTMLTextAreaElement | null)?.focus(), 30);
  };
  const onEnd = (e: DragEndEvent) => {
    setDragId(null);
    const from = String(e.active.id), to = e.over ? String(e.over.id) : null;
    if (!to || from === to) return;
    const ids = rows.map((r) => r.id); const fi = ids.indexOf(from), ti = ids.indexOf(to);
    api.move(from, fi < ti ? to : ti > 0 ? ids[ti - 1] : null);
  };

  return (
    <div className="n-table-scroll">
      <DndContext sensors={sensors} onDragStart={(e) => setDragId(String(e.active.id))} onDragEnd={onEnd} onDragCancel={() => setDragId(null)}>
        <table ref={tableRef} className="n-table" style={{ width: total + 28 + (readOnly ? 0 : 40) }}>
          <colgroup><col className="n-gutter-col" style={{ width: 28 }} />{cols.map((c) => <col key={c.id} style={{ width: width(c) }} />)}{!readOnly && <col style={{ width: 40 }} />}</colgroup>
          <thead>
            <tr>
              <th className="n-gutter" />
              {cols.map((c) => (
                <th key={c.id} ref={(el) => { thRefs.current[c.id] = el; }} scope="col">
                  <button className="n-th-btn" disabled={readOnly} tabIndex={readOnly ? -1 : 0} aria-label={tr('Propiedad {0}', c.name)} onClick={() => setMenuCol(c.id)}><span className="n-th-i">{TYPE_ICON[c.type]}</span><span className="n-th-t">{c.name}</span></button>
                  {!readOnly && <div className="n-resizer" role="separator" aria-label={tr('Ajustar ancho de {0}', c.name)} onPointerDown={(e) => startResize(e, c)} />}
                </th>
              ))}
              {!readOnly && <th className="n-th-add"><button ref={addBtn} className="n-iconbtn" aria-label={tr('Agregar propiedad')} onClick={() => setAddOpen(true)}>＋</button></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => <TableRow key={r.id} row={r} cols={cols} ctx={ctx} readOnly={readOnly} canDrag={!readOnly && !sorted} onOpen={onOpen} onDelete={() => void api.removeRow(r.id)} title={cellTitle(db, r)} />)}
          </tbody>
          {(!readOnly || cols.some((c) => view.calc?.[c.id])) && <tfoot>
            {!readOnly && <tr><td className="n-gutter" /><td className="n-td-new" colSpan={cols.length + 1}><button className="n-new-row" onClick={() => void newRow()}>{tr('＋ Nuevo')}</button></td></tr>}
            <tr>
            <td className="n-gutter" />
            {cols.map((c) => <CalcCell key={c.id} col={c} view={view} rows={rows} db={db} env={ctx.env} readOnly={readOnly} updateView={updateView} />)}
            {!readOnly && <td className="n-td-end" />}
          </tr></tfoot>}
        </table>
        <DragOverlay>{dragId ? <div className="n-drag-row">{cellTitle(db, db.rows.find((r) => r.id === dragId)!) || tr('Sin título')}</div> : null}</DragOverlay>
      </DndContext>
      <div className="n-db-count">{rows.length} {rows.length === 1 ? tr('fila') : tr('filas')}</div>
      {addOpen && <Popover anchor={addBtn.current} onClose={() => setAddOpen(false)} className="n-menu" align="right"><div className="n-menu-h">{tr('Tipo de propiedad')}</div>{NEW_TYPES.map((t) => <button key={t} className="n-menu-item" aria-label={TYPE_LABEL[t]} onClick={() => addColumn(t)}><span className="n-th-i">{TYPE_ICON[t]}</span>{TYPE_LABEL[t]}</button>)}</Popover>}
      {menuCol && db.columns.find((c) => c.id === menuCol) && <ColumnMenu col={db.columns.find((c) => c.id === menuCol)!} anchor={thRefs.current[menuCol] ?? addBtn.current} db={db} view={view} api={api} updateView={updateView} onClose={() => setMenuCol(null)} />}
    </div>
  );
}

function CalcCell({ col, view, rows, db, env, readOnly, updateView }: { col: Column; view: DbView; rows: Row[]; db: Database; env: CellCtx['env']; readOnly: boolean; updateView: ViewProps['updateView'] }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const cur = view.calc?.[col.id];
  const set = (k?: Calc) => { const { [col.id]: _, ...rest } = view.calc ?? {}; updateView({ calc: k ? { ...rest, [col.id]: k } : rest }); setOpen(false); };
  return <td className={`n-calc${col.type === 'title' ? ' n-td-title' : ''}`}>
    <button ref={btn} type="button" disabled={readOnly} className={cur ? '' : 'n-calc-off'} aria-label={tr('Calcular {0}', col.name)} onClick={() => setOpen(true)}>
      {cur ? <><span className="n-faint">{CALC_LABEL[cur]}</span> {calcText(cur, col, rows, db, env) || '—'}</> : readOnly ? '' : tr('Calcular')}
    </button>
    {open && <Popover anchor={btn.current} onClose={() => setOpen(false)} className="n-menu">
      <button className="n-menu-item" onClick={() => set()}>{tr('Ninguno')}{cur ? '' : ' ✓'}</button>
      {calcsFor(col).map((k) => <button key={k} className="n-menu-item" onClick={() => set(k)}>{CALC_LABEL[k]}{k === cur ? ' ✓' : ''}</button>)}
    </Popover>}
  </td>;
}

function TableRow({ row, cols, ctx, readOnly, canDrag, onOpen, onDelete, title }: { row: Row; cols: Column[]; ctx: CellCtx; readOnly: boolean; canDrag: boolean; onOpen: (id: string) => void; onDelete: () => void; title: string }) {
  const drag = useDraggable({ id: row.id, disabled: !canDrag });
  const drop = useDroppable({ id: row.id });
  return (
    <tr ref={drop.setNodeRef} data-row={row.id} className={`n-row${drag.isDragging ? ' dragging' : ''}${drop.isOver && !drag.isDragging ? ' over' : ''}`}>
      <td className="n-gutter">{canDrag && <button ref={drag.setNodeRef} className="n-handle" aria-label={tr('Arrastrar fila {0}', title)} {...drag.listeners} {...drag.attributes}>⋮⋮</button>}</td>
      {cols.map((c) => (
        <td key={c.id} className={`n-td n-td-${c.type}`}>
          <CellEditor col={c} row={row} ctx={ctx} />
          {c.type === 'title' && <button className="n-open" onClick={() => onOpen(row.id)} aria-label={tr('Abrir {0}', title || tr('fila'))}>{tr('ABRIR')}</button>}
        </td>
      ))}
      {!readOnly && <td className="n-td n-td-end"><button className="n-iconbtn n-row-del" aria-label={tr('Eliminar fila {0}', title)} onClick={onDelete}>×</button></td>}
    </tr>
  );
}

function FormulaField({ col, onChange }: { col: Column; onChange: (f: string) => void }) {
  const [v, setV] = useState(col.formula ?? '');
  return <div className="n-formula-edit">
    <div className="n-menu-h">{tr('Fórmula')}</div>
    <textarea className="n-input n-formula-in" aria-label={tr('Fórmula')} rows={3} spellCheck={false} value={v} placeholder={`prop("${tr('Nombre')}")`} onChange={(e) => setV(e.target.value)} onBlur={() => { if (v !== (col.formula ?? '')) onChange(v); }} />
    <div className="n-formula-hint n-faint">{tr('prop("Nombre"), + − × /, comparaciones, if(c, a, b), concat(…), length(x), round(n, d), now(), dateBetween(a, b, "days")')}</div>
  </div>;
}

function RelationTarget({ col, db, onChange }: { col: Column; db: Database; onChange: (id: string) => void }) {
  const [list, setList] = useState<DatabaseSummary[] | null>(null);
  useEffect(() => { void listDatabases().then(setList, () => setList([])); }, []);
  return <div className="n-formula-edit">
    <div className="n-menu-h">{tr('Base de datos relacionada')}</div>
    <select className="n-input" aria-label={tr('Base de datos relacionada')} value={col.relationDb ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">{tr('Elige una…')}</option>
      {(list ?? []).map((d) => <option key={d.id} value={d.id}>{d.id === db.id ? `${tr('(esta)')} ` : ''}{d.title || d.pageTitle || tr('Sin título')}{d.title && d.pageTitle && d.title !== d.pageTitle ? ` · ${d.pageTitle}` : ''}</option>)}
    </select>
  </div>;
}

function ColumnMenu({ col, anchor, db, view, api, updateView, onClose }: { col: Column; anchor: HTMLElement | null; db: Database; view: DbView; api: DbApi; updateView: (p: Partial<DbView>) => void; onClose: () => void }) {
  const [types, setTypes] = useState(false);
  const patchCol = (p: Partial<Column>) => api.updateDb({ columns: db.columns.map((c) => (c.id === col.id ? { ...c, ...p } : c)) });
  const isTitle = col.type === 'title';
  const idx = db.columns.findIndex((c) => c.id === col.id);
  // neighbours are the visible ones: hopping over a hidden column would look like nothing happened
  const neighbour = (dir: number) => { let j = idx + dir; while (j >= 1 && j < db.columns.length && view.hidden?.includes(db.columns[j].id)) j += dir; return j >= 1 && j < db.columns.length ? j : -1; };
  const move = (dir: number) => { const j = neighbour(dir); if (j < 0) return; const cs = [...db.columns]; const [x] = cs.splice(idx, 1); cs.splice(j, 0, x); api.updateDb({ columns: cs }); };
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-menu" width={240}>
      <input className="n-input" autoFocus onFocus={(e) => e.target.select()} aria-label={tr('Nombre de la propiedad')} value={col.name} onChange={(e) => patchCol({ name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && onClose()} />
      {!isTitle && <button className="n-menu-item" onClick={() => setTypes((t) => !t)}><span className="n-th-i">{TYPE_ICON[col.type]}</span>{tr('Tipo:')} {TYPE_LABEL[col.type]}</button>}
      {types && NEW_TYPES.map((t) => <button key={t} className="n-menu-item n-sub" onClick={() => { api.changeType(col, t); setTypes(false); }}>{TYPE_ICON[t]} {TYPE_LABEL[t]}{t === col.type ? ' ✓' : ''}</button>)}
      {col.type === 'formula' && <FormulaField col={col} onChange={(formula) => patchCol({ formula })} />}
      {col.type === 'relation' && <RelationTarget col={col} db={db} onChange={(relationDb) => { patchCol({ relationDb }); for (const r of db.rows) if (!isEmpty(r.cells[col.id])) api.setCell(r.id, col.id, []); }} />}
      <button className="n-menu-item" onClick={() => { updateView({ sort: [{ columnId: col.id, dir: 'asc' }] }); onClose(); }}>{tr('↑ Ordenar ascendente')}</button>
      <button className="n-menu-item" onClick={() => { updateView({ sort: [{ columnId: col.id, dir: 'desc' }] }); onClose(); }}>{tr('↓ Ordenar descendente')}</button>
      {!isTitle && neighbour(-1) > 0 && <button className="n-menu-item" onClick={() => { move(-1); onClose(); }}>{tr('← Mover a la izquierda')}</button>}
      {!isTitle && neighbour(1) > 0 && <button className="n-menu-item" onClick={() => { move(1); onClose(); }}>{tr('→ Mover a la derecha')}</button>}
      {!isTitle && <button className="n-menu-item" onClick={() => { updateView({ hidden: [...(view.hidden ?? []), col.id] }); onClose(); }}>{tr('Ocultar')}</button>}
      {!isTitle && <button className="n-menu-item n-danger" onClick={() => { api.removeColumn(col); onClose(); }}>{tr('Eliminar propiedad')}</button>}
    </Popover>
  );
}

// ───────── board ─────────
const collide: CollisionDetection = (args) => {
  const p = pointerWithin(args); const hits = p.length ? p : rectIntersection(args);
  return hits.find((h) => String(h.id).startsWith('card:')) ? hits.filter((h) => String(h.id).startsWith('card:')) : hits;
};

function BoardView({ db, view, rows, api, ctx, readOnly, onOpen, pin }: ViewProps) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [dragId, setDragId] = useState<string | null>(null);
  const groupCol = db.columns.find((c) => c.id === view.groupBy && c.type === 'select') ?? db.columns.find((c) => c.type === 'select');
  const titleCol = db.columns.find((c) => c.type === 'title')!;
  const shown = db.columns.filter((c) => c.type !== 'title' && c.id !== groupCol?.id && !view.hidden?.includes(c.id));
  if (!groupCol) {
    return <div className="n-board-empty n-faint">{tr('Este tablero necesita una propiedad de selección para agrupar.')} {!readOnly && <button className="n-link-btn" onClick={() => { const c: Column = { id: uid(), name: tr('Estado'), type: 'select', options: [] }; api.updateDb({ columns: [...db.columns, c], views: db.views.map((v) => (v.id === view.id ? { ...v, groupBy: c.id } : v)) }); }}>{tr('Crear propiedad «Estado»')}</button>}</div>;
  }
  const valueOf = (r: Row) => { const v = r.cells[groupCol.id]; return typeof v === 'string' && optOf(groupCol, v) ? v : ''; };
  const groups = [...(groupCol.options ?? []).map((o) => ({ id: o.id, label: o.value })), ...(rows.some((r) => !valueOf(r)) ? [{ id: '', label: '' }] : [])];
  const byGroup = (g: string) => rows.filter((r) => valueOf(r) === g);

  const onEnd = (e: DragEndEvent) => {
    setDragId(null);
    const rowId = String(e.active.id); const over = e.over ? String(e.over.id) : null; if (!over) return;
    const row = db.rows.find((r) => r.id === rowId)!;
    let target: string; let afterId: string | null | undefined;
    if (over.startsWith('card:')) {
      const tid = over.slice(5); if (tid === rowId) return;
      const trow = db.rows.find((r) => r.id === tid)!; target = valueOf(trow);
      const list = byGroup(target).filter((r) => r.id !== rowId); const ti = list.findIndex((r) => r.id === tid);
      const ar = e.active.rect.current.translated; const or = e.over!.rect;
      const below = ar ? ar.top + ar.height / 2 > or.top + or.height / 2 : false;
      afterId = below ? tid : ti > 0 ? list[ti - 1].id : (() => { const gi = db.rows.filter((r) => r.id !== rowId).findIndex((r) => r.id === tid); return gi > 0 ? db.rows.filter((r) => r.id !== rowId)[gi - 1].id : null; })();
    } else {
      target = over.slice(4); const list = byGroup(target).filter((r) => r.id !== rowId);
      afterId = list.length ? list[list.length - 1].id : undefined;
    }
    if (valueOf(row) !== target) api.setCell(rowId, groupCol.id, target || null);
    if (afterId !== undefined) void api.move(rowId, afterId);
  };
  const dragging = dragId ? db.rows.find((r) => r.id === dragId) : null;

  return (
    <DndContext sensors={sensors} collisionDetection={collide} onDragStart={(e: DragStartEvent) => setDragId(String(e.active.id))} onDragEnd={onEnd} onDragCancel={() => setDragId(null)}>
      <div className="n-board" data-testid="board">
        {groups.map((g) => (
          <BoardColumn key={g.id || 'none'} id={g.id} col={groupCol} label={g.label} count={byGroup(g.id).length} readOnly={readOnly}
            onAdd={async () => { const r = await api.addRow({ [groupCol.id]: g.id || null }, byGroup(g.id).slice(-1)[0]?.id); pin(r.id); onOpen(r.id); }}>
            {byGroup(g.id).map((r) => <BoardCard key={r.id} row={r} titleCol={titleCol} shown={shown} readOnly={readOnly} onOpen={onOpen} ctx={ctx} />)}
          </BoardColumn>
        ))}
      </div>
      <DragOverlay>{dragging ? <div className="n-card n-card-overlay"><div className="n-card-title">{String(dragging.cells[titleCol.id] || tr('Sin título'))}</div></div> : null}</DragOverlay>
    </DndContext>
  );
}

function BoardColumn({ id, col, label, count, children, onAdd, readOnly }: { id: string; col: Column; label: string; count: number; children: React.ReactNode; onAdd: () => void; readOnly: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: `col:${id}` });
  const opt = optOf(col, id);
  return (
    <section ref={setNodeRef} className={`n-col${isOver ? ' over' : ''}`} aria-label={label || tr('Sin {0}', col.name)}>
      <header className="n-col-head">
        {opt ? <Tag col={col} opt={opt} /> : <span className="n-tag n-bg-gray">{tr('Sin')} {col.name.toLowerCase()}</span>}
        <span className="n-col-count">{count}</span>
      </header>
      {children}
      {!readOnly && <button className="n-col-add" onClick={onAdd}>{tr('＋ Nuevo')}</button>}
    </section>
  );
}

function BoardCard({ row, titleCol, shown, readOnly, onOpen, ctx }: { row: Row; titleCol: Column; shown: Column[]; readOnly: boolean; onOpen: (id: string) => void; ctx: CellCtx }) {
  const drag = useDraggable({ id: row.id, disabled: readOnly });
  const drop = useDroppable({ id: `card:${row.id}` });
  const chips = shown.filter((c) => c.type === 'formula' || !isEmpty(row.cells[c.id]));
  return (
    <div ref={(el) => { drag.setNodeRef(el); drop.setNodeRef(el); }} className={`n-card${drag.isDragging ? ' dragging' : ''}`} data-card={row.id} {...drag.listeners} {...drag.attributes} role="button" tabIndex={0}
      onClick={() => onOpen(row.id)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(row.id); }}>
      <div className="n-card-title">{row.icon && <span className="n-emoji">{row.icon} </span>}{String(row.cells[titleCol.id] || '') || <span className="n-faint">{tr('Sin título')}</span>}</div>
      {chips.length > 0 && <div className="n-card-props">{chips.map((c) => <CellChip key={c.id} col={c} row={row} ctx={ctx} />)}</div>}
    </div>
  );
}


// ───────── gallery + list ─────────
/** first image in the row's body: wiki files (file:<id>) or https links */
function coverOf(blocks: Block[] | undefined): string | null {
  for (const b of blocks ?? []) {
    if (b.type === 'image') { const u = (b.props as { url?: string }).url ?? ''; if (u.startsWith('file:')) return `/api/files/${u.slice(5)}`; if (/^https:\/\//i.test(u)) return u; }
    const inner = coverOf(b.children); if (inner) return inner;
  }
  return null;
}

function CardsView({ db, view, rows, api, ctx, readOnly, onOpen, pin }: ViewProps) {
  const gallery = view.type === 'gallery';
  const titleCol = db.columns.find((c) => c.type === 'title')!;
  const shown = db.columns.filter((c) => c.type !== 'title' && !view.hidden?.includes(c.id));
  const has = (r: Row, c: Column) => (c.type === 'formula' ? !!formulaText(((x) => (x.ok ? x.value : 'Error'))(formulaValue(db, ctx.env, r, c))) : c.type === 'relation' ? relTitles(ctx.env, r.cells[c.id]).length > 0 : !isEmpty(r.cells[c.id]));
  const add = async () => { const r = await api.addRow({}, rows.length && !view.sort?.length ? rows[rows.length - 1].id : undefined); pin(r.id); onOpen(r.id); };
  return (
    <div>
      <div className={gallery ? 'n-gallery' : 'n-list'} data-testid={gallery ? 'gallery' : 'list'}>
        {rows.map((r) => {
          const cover = gallery ? coverOf(api.rowContent(r)) : null;
          const props = shown.filter((c) => has(r, c)).slice(0, gallery ? 3 : 99);
          return (
            <div key={r.id} className={gallery ? 'n-gcard' : 'n-lrow'} data-card={r.id} role="button" tabIndex={0} onClick={() => onOpen(r.id)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(r.id); }}>
              {gallery && (cover ? <img className="n-gcover" src={cover} alt="" loading="lazy" /> : <div className="n-gcover n-gcover-empty" />)}
              <div className="n-gtitle">{r.icon && <span className="n-emoji">{r.icon} </span>}{String(r.cells[titleCol.id] || '') || <span className="n-faint">{tr('Sin título')}</span>}</div>
              {props.length > 0 && <div className="n-card-props">{props.map((c) => <CellChip key={c.id} col={c} row={r} ctx={ctx} />)}</div>}
            </div>
          );
        })}
      </div>
      {!readOnly && <button className="n-new-row n-new-cards" onClick={() => void add()}>{tr('＋ Nuevo')}</button>}
      <div className="n-db-count">{rows.length} {rows.length === 1 ? tr('fila') : tr('filas')}</div>
    </div>
  );
}
