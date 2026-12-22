import { useState } from 'react';
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import type { Column, Database, DbView, Row } from '../../shared/contract.ts';
import { lang, tr } from '../../shared/i18n.ts';
import { CellChip, type CellCtx } from './Cells';
import { addMonths, cellTitle, formatDate, isEmpty, monthDays, today } from './dbutil';
import type { ViewProps } from './Database';
import { uid } from './store';

export const dateColOf = (db: Database, v: DbView): Column | undefined => db.columns.find((c) => c.id === v.dateBy && c.type === 'date') ?? db.columns.find((c) => c.type === 'date');
const LOCALE = lang() === 'es' ? 'es-MX' : lang();
const fmt = (iso: string, o: Intl.DateTimeFormatOptions) => new Date(`${iso}T12:00:00Z`).toLocaleDateString(LOCALE, { ...o, timeZone: 'UTC' });
const FIT = 3; // cards per day before «más»

export function CalendarView({ db, view, rows, api, ctx, readOnly, onOpen, pin }: ViewProps) {
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [day, setDay] = useState(today); // the day listed below the grid on a phone
  const [full, setFull] = useState<string | null>(null);
  const [showUndated, setShowUndated] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const col = dateColOf(db, view);
  if (!col) return <div className="n-board-empty n-faint">{tr('Este calendario necesita una propiedad de fecha.')} {!readOnly && <button className="n-link-btn" onClick={() => api.updateDb({ columns: [...db.columns, { id: uid(), name: tr('Fecha'), type: 'date' }] })}>{tr('Crear propiedad «Fecha»')}</button>}</div>;
  const shown = db.columns.filter((c) => c.type !== 'title' && c.id !== col.id && !view.hidden?.includes(c.id));
  const byDay = new Map<string, Row[]>(), undated: Row[] = [];
  for (const r of rows) { const d = r.cells[col.id]; if (typeof d === 'string' && d) byDay.set(d, [...(byDay.get(d) ?? []), r]); else undated.push(r); }
  const add = async (d: string) => { const r = await api.addRow({ [col.id]: d }); pin(r.id); onOpen(r.id); };
  const go = (n: number) => { const m = addMonths(month, n); setMonth(m); setDay(m === today().slice(0, 7) ? today() : `${m}-01`); setFull(null); };
  const onEnd = (e: DragEndEvent) => { setDragId(null); const to = e.over && String(e.over.id); if (to && db.rows.find((r) => r.id === e.active.id)?.cells[col.id] !== to) api.setCell(String(e.active.id), col.id, to); };
  const days = monthDays(month), now = today(), dragging = db.rows.find((r) => r.id === dragId);
  const item = (r: Row) => <Item key={r.id} row={r} title={cellTitle(db, r)} shown={shown} ctx={ctx} readOnly={readOnly} onOpen={onOpen} />;
  return (
    <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragStart={(e) => setDragId(String(e.active.id))} onDragEnd={onEnd} onDragCancel={() => setDragId(null)}>
      <div className="n-cal" data-testid="calendar">
        <div className="n-cal-head">
          <b aria-live="polite">{fmt(`${month}-15`, { month: 'long', year: 'numeric' })}</b><span className="n-db-spacer" />
          {undated.length > 0 && <button className="n-cal-undated" aria-expanded={showUndated} onClick={() => setShowUndated((v) => !v)}>{tr('Sin fecha ({0})', undated.length)}</button>}
          <button className="n-iconbtn" aria-label={tr('Mes anterior')} onClick={() => go(-1)}>‹</button>
          <button className="n-cal-today" onClick={() => { setMonth(now.slice(0, 7)); setDay(now); }}>{tr('Hoy')}</button>
          <button className="n-iconbtn" aria-label={tr('Mes siguiente')} onClick={() => go(1)}>›</button>
        </div>
        {showUndated && undated.length > 0 && <div className="n-cal-tray">{undated.map(item)}</div>}
        <div className="n-cal-week" aria-hidden>{days.slice(0, 7).map((d) => <span key={d}>{fmt(d, { weekday: 'short' }).replace('.', '')}</span>)}</div>
        <div className="n-cal-grid">
          {days.map((d) => {
            const list = byDay.get(d) ?? [], cut = full === d || list.length <= FIT + 1 ? list : list.slice(0, FIT);
            return <Day key={d} date={d} out={!d.startsWith(month)} today={d === now} sel={d === day} count={list.length} readOnly={readOnly} onAdd={() => void add(d)} onPick={() => setDay(d)}>
              {cut.map(item)}
              {cut.length < list.length && <button className="n-cal-more" onClick={() => setFull(d)}>{tr('{0} más', list.length - cut.length)}</button>}
            </Day>;
          })}
        </div>
        <div className="n-cal-day" data-testid="calendar-day">
          <div className="n-cal-day-h"><b>{formatDate(day)}</b>{!readOnly && <button className="n-iconbtn" aria-label={tr('Agregar el {0}', formatDate(day))} onClick={() => void add(day)}>＋</button>}</div>
          {(byDay.get(day) ?? []).map((r) => <button key={r.id} className="n-cal-item" onClick={() => onOpen(r.id)}>{r.icon} {cellTitle(db, r) || tr('Sin título')}</button>)}
          {!byDay.has(day) && <div className="n-faint">{tr('Nada este día')}</div>}
        </div>
      </div>
      <DragOverlay>{dragging ? <div className="n-cal-item n-card-overlay">{cellTitle(db, dragging) || tr('Sin título')}</div> : null}</DragOverlay>
    </DndContext>
  );
}

function Day({ date, out, today: isToday, sel, count, readOnly, onAdd, onPick, children }: { date: string; out: boolean; today: boolean; sel: boolean; count: number; readOnly: boolean; onAdd: () => void; onPick: () => void; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: date });
  return <div ref={setNodeRef} data-day={date} className={`n-cal-cell${out ? ' out' : ''}${isToday ? ' today' : ''}${sel ? ' sel' : ''}${isOver ? ' over' : ''}`}>
    <div className="n-cal-n">
      {!readOnly && <button className="n-iconbtn n-cal-add" aria-label={tr('Agregar el {0}', formatDate(date))} onClick={onAdd}>＋</button>}
      <span>{Number(date.slice(8))}</span>
    </div>
    <button className="n-cal-pick" aria-label={`${formatDate(date)}, ${count}`} onClick={onPick}>{count > 0 && <i />}</button>
    {children}
  </div>;
}

function Item({ row, title, shown, ctx, readOnly, onOpen }: { row: Row; title: string; shown: Column[]; ctx: CellCtx; readOnly: boolean; onOpen: (id: string) => void }) {
  const drag = useDraggable({ id: row.id, disabled: readOnly });
  const chips = shown.filter((c) => !isEmpty(row.cells[c.id])).slice(0, 2);
  return <div ref={drag.setNodeRef} className={`n-cal-item${drag.isDragging ? ' dragging' : ''}`} data-card={row.id} {...drag.listeners} {...drag.attributes} role="button" tabIndex={0} onClick={() => onOpen(row.id)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(row.id); }}>
    <div className="n-cal-t">{row.icon && <span className="n-emoji">{row.icon} </span>}{title || <span className="n-faint">{tr('Sin título')}</span>}</div>
    {chips.length > 0 && <div className="n-card-props">{chips.map((c) => <CellChip key={c.id} col={c} row={row} ctx={ctx} />)}</div>}
  </div>;
}
