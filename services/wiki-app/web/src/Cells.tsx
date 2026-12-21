import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CellValue, Column, Database, Row, SelectOption } from '../../shared/contract.ts';
import { Link } from 'react-router';
import { formulaValue, IMG, OPTION_COLORS, cellTitle, fileNames, formatDate, isStatusCol, optOf, relTitles, type DbEnv } from './dbutil';
import { formulaText } from '../../shared/formula.ts';
import { ApiError, getDatabase, uploadFile } from './api';
import { norm, showToast } from './store';
import { Popover } from './ui';
import { tr } from '../../shared/i18n.ts';

export const EMAIL_RE = /^[^\s@<>"',;:()\[\]\\]+@[^\s@<>"',;:()\[\]\\]+\.[^\s@<>"',;:()\[\]\\]+$/;
export const PHONE_RE = /^\+?[0-9()\-. ]{3,30}$/;

export type CellCtx = {
  readOnly: boolean;
  setCell: (rowId: string, colId: string, v: CellValue) => void;
  createOption: (col: Column, value: string) => SelectOption;
  editOption: (col: Column, optId: string, patch: Partial<SelectOption> | null) => void;
  env: DbEnv;
  /** page that holds the database (uploaded files belong to it) */
  pageId: string;
  addFiles: (m: Record<string, { name: string; type: string }>) => void;
  /** the database being shown, for formulas */
  db: Database;
};

export function Tag({ col, opt }: { col: Column; opt: SelectOption }) {
  return isStatusCol(col)
    ? <span className={`n-pill n-bg-${opt.color}`}><i className="n-dot" />{opt.value}</span>
    : <span className={`n-tag n-bg-${opt.color}`}>{opt.value}</span>;
}

export function SelectPicker({ col, selected, multi, anchor, onClose, onPick, onCreate, onEdit }: { col: Column; selected: string[]; multi: boolean; anchor: HTMLElement | null; onClose: () => void; onPick: (ids: string[]) => void; onCreate: (value: string) => SelectOption; onEdit: (optId: string, patch: Partial<SelectOption> | null) => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string[]>(selected);
  const [editing, setEditing] = useState<string | null>(null);
  const opts = useMemo(() => (col.options ?? []).filter((o) => !q || norm(o.value).includes(norm(q))), [col.options, q]);
  const exact = (col.options ?? []).some((o) => norm(o.value) === norm(q.trim()));
  const choose = (id: string) => {
    if (!multi) { onPick(sel[0] === id ? [] : [id]); onClose(); return; }
    const n = sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]; setSel(n); onPick(n);
  };
  const create = () => { const o = onCreate(q.trim()); setQ(''); if (!multi) { onPick([o.id]); onClose(); } else { const n = [...sel, o.id]; setSel(n); onPick(n); } };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (!q.trim()) { onClose(); return; }
    const ex = (col.options ?? []).find((o) => norm(o.value) === norm(q.trim()));
    if (ex) { choose(ex.id); setQ(''); } else create();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-select-pop" width={Math.max(220, anchor?.getBoundingClientRect().width ?? 0)}>
      <div className="n-select-sel">
        {sel.map((id) => { const o = optOf(col, id); return o ? <Tag key={id} col={col} opt={o} /> : null; })}
        <input autoFocus aria-label={tr('Buscar o crear opción')} placeholder={sel.length ? '' : tr('Buscar o crear una opción…')} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} />
      </div>
      <div className="n-select-h">{tr('Selecciona una opción o crea una')}</div>
      <div className="n-select-list">
        {opts.map((o) => (
          <div key={o.id}>
            <div className="n-select-opt-row">
              <button className="n-select-opt" onClick={() => choose(o.id)}><Tag col={col} opt={o} />{sel.includes(o.id) && <span className="n-check">✓</span>}</button>
              <button className="n-iconbtn n-opt-edit" aria-label={tr('Editar opción {0}', o.value)} onClick={() => setEditing(editing === o.id ? null : o.id)}>···</button>
            </div>
            {editing === o.id && (
              <div className="n-opt-editor">
                <input className="n-input" aria-label={tr('Nombre de la opción')} defaultValue={o.value} onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== o.value) onEdit(o.id, { value: v }); }} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
                <div className="n-opt-colors">{OPTION_COLORS.map((k) => <button key={k} className={`n-opt-color n-bg-${k}`} aria-label={`Color ${k}`} aria-pressed={o.color === k} onClick={() => onEdit(o.id, { color: k })}>{o.color === k ? '✓' : ''}</button>)}</div>
                <button className="n-menu-item n-danger" onClick={() => { setSel((s) => s.filter((x) => x !== o.id)); setEditing(null); onEdit(o.id, null); }}>{tr('Eliminar opción')}</button>
              </div>
            )}
          </div>
        ))}
        {q.trim() && !exact && <button className="n-select-opt" onClick={create}>{tr('Crear')} <span className="n-tag n-bg-gray">{q.trim()}</span></button>}
      </div>
    </Popover>
  );
}

function SelectCell({ col, row, ctx }: { col: Column; row: Row; ctx: CellCtx }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const multi = col.type === 'multiSelect';
  const v = row.cells[col.id];
  const ids = multi ? (Array.isArray(v) ? v : []) : typeof v === 'string' && v ? [v] : [];
  return (
    <>
      <button ref={ref} className="n-cell-select" disabled={ctx.readOnly} aria-label={col.name} onClick={() => setOpen(true)}>
        {ids.map((id) => { const o = optOf(col, id); return o ? <Tag key={id} col={col} opt={o} /> : null; })}
      </button>
      {open && <SelectPicker col={col} selected={ids} multi={multi} anchor={ref.current} onClose={() => setOpen(false)} onCreate={(val) => ctx.createOption(col, val)} onEdit={(id, p) => ctx.editOption(col, id, p)}
        onPick={(n) => ctx.setCell(row.id, col.id, multi ? n : n[0] ?? null)} />}
    </>
  );
}

/** Notion-style date: shows "20 nov 2025"; editors click to open the native date input in a small popover. */
export function DateValue({ value, onChange, disabled, label }: { value: string; onChange: (v: string) => void; disabled: boolean; label: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  if (disabled) return <span className="n-date-static">{formatDate(value)}</span>;
  return (
    <>
      <button ref={ref} type="button" className="n-date-btn" aria-label={label} onClick={() => setOpen(true)}>{formatDate(value)}</button>
      {open && <Popover anchor={ref.current} onClose={() => setOpen(false)} className="n-menu" width={200}>
        <input type="date" autoFocus className="n-input" aria-label={tr('{0} (fecha)', label)} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(false); }} />
        {value && <button className="n-menu-item" onClick={() => { onChange(''); setOpen(false); }}>{tr('Quitar fecha')}</button>}
      </Popover>}
    </>
  );
}

function AutoText({ value, onCommit, label, placeholder, className }: { value: string; onCommit: (v: string) => void; label: string; placeholder?: string; className?: string }) {
  const [v, setV] = useState(value);
  const focused = useRef(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!focused.current) setV(value); }, [value]);
  useLayoutEffect(() => { const t = ta.current; if (t) { t.style.height = '0'; t.style.height = `${t.scrollHeight}px`; } }, [v]);
  return <textarea ref={ta} rows={1} spellCheck={false} className={`n-cell-input n-cell-text ${className ?? ''}`} aria-label={label} placeholder={placeholder} value={v}
    onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; if (v !== value) onCommit(v); }}
    onChange={(e) => setV(e.target.value.replace(/\n/g, ' '))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLTextAreaElement).blur(); } }} />;
}

function Static({ col, v }: { col: Column; v: CellValue | undefined }) {
  if (col.type === 'checkbox') return <span className="n-cell-static n-static-check" aria-label={`${col.name}: ${v === true ? tr('sí') : tr('no')}`}>{v === true ? '☑' : '☐'}</span>;
  if (col.type === 'select' || col.type === 'multiSelect') return <div className="n-cell-static n-static-tags"><SelectChips col={col} v={v} /></div>;
  if (col.type === 'date') return <span className="n-cell-static">{formatDate(v)}</span>;
  if (col.type === 'url' && typeof v === 'string' && v) {
    // only real web/mail links: "javascript:" would run on click, and "example.com" alone would resolve against the wiki's own address
    const href = /^(https?:\/\/|mailto:)/i.test(v) ? v : /^[^\s/:]+\.[a-z]{2,}(\/\S*)?$/i.test(v) ? `https://${v}` : null;
    return href ? <a className="n-cell-static n-cell-url" href={href} target="_blank" rel="noreferrer">{v}</a> : <span className="n-cell-static">{v}</span>;
  }
  return <span className={`n-cell-static${col.type === 'title' ? ' n-cell-title' : ''}`}>{v === null || v === undefined ? '' : String(v)}</span>;
}

function TextInput({ value, onCommit, label, disabled }: { value: string; onCommit: (v: string) => boolean | void; label: string; disabled: boolean }) {
  const [v, setV] = useState(value);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setV(value); }, [value]);
  return <input className="n-cell-input" aria-label={label} disabled={disabled} value={v}
    onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; if (v !== value && onCommit(v) === false) setV(value); }}
    onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />;
}


const idsOf = (v: CellValue | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** email / phone: plain input that checks the text; a small link next to it opens the mail or phone app */
function ContactCell({ col, v, ctx, set }: { col: Column; v: CellValue | undefined; ctx: CellCtx; set: (x: CellValue) => void }) {
  const s = typeof v === 'string' ? v : '';
  const href = contactHref(col, s);
  if (ctx.readOnly) return href ? <a className="n-cell-static n-cell-url" href={href}>{s}</a> : <span className="n-cell-static">{s}</span>;
  return (
    <div className="n-cell-contact">
      <TextInput label={col.name} disabled={false} value={s} onCommit={(x) => {
        const t = x.trim();
        if (!t) { set(null); return; }
        if (!(col.type === 'email' ? EMAIL_RE.test(t) && t.length <= 254 : PHONE_RE.test(t))) { showToast(col.type === 'email' ? tr('Correo no válido') : tr('Teléfono no válido')); return false; }
        set(t);
      }} />
      {href && <a className="n-cell-link" href={href} aria-label={`${col.type === 'email' ? tr('Escribir a') : tr('Llamar a')} ${s}`} title={s}>{col.type === 'email' ? '✉' : '✆'}</a>}
    </div>
  );
}
export const contactHref = (col: Column, s: string) => (col.type === 'email' ? (EMAIL_RE.test(s) ? `mailto:${s}` : null) : PHONE_RE.test(s) ? `tel:${s.replace(/[^0-9+]/g, '')}` : null);

function FileChip({ id, env, onRemove }: { id: string; env: DbEnv; onRemove?: () => void }) {
  const m = env.files[id];
  const img = !!m && IMG.test(m.type);
  return (
    <span className="n-file-chip">
      <a href={`/api/files/${id}`} target="_blank" rel="noreferrer" title={m?.name}>
        {img ? <img src={`/api/files/${id}`} alt="" loading="lazy" /> : <span aria-hidden>📎</span>}
        <span className="n-file-name">{m?.name ?? tr('Archivo')}</span>
      </a>
      {onRemove && <button className="n-iconbtn" aria-label={tr('Quitar {0}', m?.name ?? tr('archivo'))} onClick={onRemove}>×</button>}
    </span>
  );
}

function FilesCell({ col, row, ctx }: { col: Column; row: Row; ctx: CellCtx }) {
  const ids = idsOf(row.cells[col.id]);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true);
    try {
      const added: string[] = []; const meta: Record<string, { name: string; type: string }> = {};
      for (const f of Array.from(list)) {
        const id = (await uploadFile(f, ctx.pageId)).slice(5);
        added.push(id); meta[id] = { name: f.name, type: f.type };
      }
      ctx.addFiles(meta);
      ctx.setCell(row.id, col.id, [...new Set([...ids, ...added])].slice(0, 20));
    } catch (e) { showToast(e instanceof ApiError && e.status === 413 ? tr('El archivo pesa más de 25 MB') : tr('No se pudo subir el archivo')); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  return (
    <div className="n-cell-files">
      {ids.map((id) => <FileChip key={id} id={id} env={ctx.env} onRemove={ctx.readOnly ? undefined : () => ctx.setCell(row.id, col.id, ids.filter((x) => x !== id))} />)}
      {!ctx.readOnly && <>
        <input ref={input} type="file" multiple hidden aria-label={tr('Subir archivos a {0}', col.name)} onChange={(e) => void upload(e.target.files)} />
        <button className="n-iconbtn n-file-add" disabled={busy || ids.length >= 20} aria-label={tr('Agregar archivo a {0}', col.name)} onClick={() => input.current?.click()}>{busy ? '…' : '＋'}</button>
      </>}
    </div>
  );
}

function RelationPicker({ col, selected, anchor, onClose, onChange, ctx }: { col: Column; selected: string[]; anchor: HTMLElement | null; onClose: () => void; onChange: (ids: string[]) => void; ctx: CellCtx }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(selected);
  const [target, setTarget] = useState<Database | null | undefined>(col.relationDb === ctx.db.id ? ctx.db : undefined);
  useEffect(() => { if (col.relationDb && col.relationDb !== ctx.db.id) getDatabase(col.relationDb).then(setTarget, () => setTarget(null)); }, [col.relationDb, ctx.db.id]);
  const rows = (target?.rows ?? []).map((r) => ({ id: r.id, title: cellTitle(target!, r), icon: r.icon })).filter((r) => !q || norm(r.title).includes(norm(q)));
  const toggle = (id: string) => { const n = sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]; setSel(n); onChange(n); };
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-select-pop" width={Math.max(260, anchor?.getBoundingClientRect().width ?? 0)}>
      <div className="n-select-sel"><input autoFocus aria-label={tr('Buscar fila relacionada')} placeholder={tr('Buscar una fila…')} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (rows[0]) toggle(rows[0].id); } }} /></div>
      <div className="n-select-list" role="listbox" aria-label={tr('Filas')}>
        {target === undefined && <div className="n-empty">{tr('Cargando…')}</div>}
        {target === null && <div className="n-empty">{tr('No se pudo abrir la base de datos relacionada')}</div>}
        {target && !rows.length && <div className="n-empty">{tr('Sin resultados')}</div>}
        {rows.slice(0, 100).map((r) => (
          <button key={r.id} role="option" aria-selected={sel.includes(r.id)} className="n-select-opt" onClick={() => toggle(r.id)}>
            <span>{r.icon && <span className="n-emoji">{r.icon} </span>}{r.title || <span className="n-faint">{tr('Sin título')}</span>}</span>{sel.includes(r.id) && <span className="n-check">✓</span>}
          </button>
        ))}
      </div>
    </Popover>
  );
}

function RelChips({ col, ids, env, link }: { col: Column; ids: string[]; env: DbEnv; link: boolean }) {
  void col;
  return <>{ids.filter((i) => env.titles.has(i)).map((i) => {
    const t = env.titles.get(i) || tr('Sin título');
    const page = env.rowPage.get(i);
    return link && page ? <Link key={i} className="n-rel-chip" to={`/p/${page}?row=${i}`}>{t}</Link> : <span key={i} className="n-rel-chip">{t}</span>;
  })}</>;
}

function RelationCell({ col, row, ctx }: { col: Column; row: Row; ctx: CellCtx }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const ids = idsOf(row.cells[col.id]);
  if (ctx.readOnly) return <div className="n-cell-static n-cell-rel"><RelChips col={col} ids={ids} env={ctx.env} link /></div>;
  if (!col.relationDb) return <span className="n-cell-static n-faint">{tr('Elige una base de datos en la propiedad')}</span>;
  return (
    <div ref={box} className="n-cell-rel" onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) setOpen(true); }}>
      <RelChips col={col} ids={ids} env={ctx.env} link />
      <button className="n-iconbtn n-file-add" aria-label={tr('Editar {0}', col.name)} onClick={() => setOpen(true)}>＋</button>
      {open && <RelationPicker col={col} selected={ids} anchor={box.current} onClose={() => setOpen(false)} onChange={(n) => ctx.setCell(row.id, col.id, n)} ctx={ctx} />}
    </div>
  );
}

const shown = (v: Parameters<typeof formulaText>[0]) => (typeof v === 'boolean' ? tr(v ? 'Sí' : 'No') : formulaText(v));
function FormulaCell({ col, row, ctx }: { col: Column; row: Row; ctx: CellCtx }) {
  const r = formulaValue(ctx.db, ctx.env, row, col);
  if (!r.ok) return <span className="n-cell-static n-formula-err" title={r.error}>Error</span>;
  const v = r.value;
  return <span className="n-cell-static n-cell-formula" data-formula>{v instanceof Date ? formatDate(formulaText(v)) : shown(v)}</span>;
}

export function CellEditor({ col, row, ctx }: { col: Column; row: Row; ctx: CellCtx }) {
  const v = row.cells[col.id];
  const set = (x: CellValue) => ctx.setCell(row.id, col.id, x);
  if (col.type === 'formula') return <FormulaCell col={col} row={row} ctx={ctx} />;
  if (col.type === 'files') return <FilesCell col={col} row={row} ctx={ctx} />;
  if (col.type === 'relation') return <RelationCell col={col} row={row} ctx={ctx} />;
  if (col.type === 'email' || col.type === 'phone') return <ContactCell col={col} v={v} ctx={ctx} set={set} />;
  if (ctx.readOnly) return <Static col={col} v={v} />;
  switch (col.type) {
    case 'select': case 'multiSelect': return <SelectCell col={col} row={row} ctx={ctx} />;
    case 'checkbox': return <label className="n-cell-check"><input type="checkbox" aria-label={col.name} checked={v === true} onChange={(e) => set(e.target.checked)} /></label>;
    case 'number': return <TextInput label={col.name} disabled={false} value={v === null || v === undefined ? '' : String(v)} onCommit={(s) => { if (s.trim() === '') { set(null); return; } const n = Number(s.replace(/[$,\s]/g, '')); if (!Number.isFinite(n)) return false; set(n); }} />;
    case 'date': return <DateValue label={col.name} disabled={false} value={typeof v === 'string' ? v : ''} onChange={(s) => set(s || null)} />;
    case 'url': {
      const s = typeof v === 'string' ? v : '';
      return <AutoText label={col.name} className="n-cell-url" value={s} onCommit={set} />;
    }
    default: return <AutoText label={col.name} className={col.type === 'title' ? 'n-cell-title' : ''} placeholder={col.type === 'title' ? tr('Sin título') : ''} value={typeof v === 'string' ? v : ''} onCommit={set} />;
  }
}

function SelectChips({ col, v }: { col: Column; v: CellValue | undefined }) {
  if (col.type === 'select') { const o = optOf(col, v); return o ? <Tag col={col} opt={o} /> : null; }
  return <>{(Array.isArray(v) ? v : []).map((i) => { const o = optOf(col, i); return o ? <Tag key={i} col={col} opt={o} /> : null; })}</>;
}

/** Read-only compact rendering for board cards. */
export function CellChip({ col, row, ctx }: { col: Column; row: Row; ctx: Pick<CellCtx, 'env' | 'db'> }) {
  const v = row.cells[col.id];
  if (col.type === 'formula') { const r = formulaValue(ctx.db, ctx.env, row, col); const t = r.ok ? shown(r.value) : 'Error'; return t ? <span className="n-card-text">{t}</span> : null; }
  if (col.type === 'relation') return <>{relTitles(ctx.env, v).map((t, i) => <span key={i} className="n-rel-chip">{t}</span>)}</>;
  if (col.type === 'files') { const n = fileNames(ctx.env, v); return n.length ? <span className="n-card-text">📎 {n.join(', ')}</span> : null; }
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (col.type === 'select') { const o = optOf(col, v); return o ? <Tag col={col} opt={o} /> : null; }
  if (col.type === 'multiSelect') return <>{(Array.isArray(v) ? v : []).map((i) => { const o = optOf(col, i); return o ? <Tag key={i} col={col} opt={o} /> : null; })}</>;
  if (col.type === 'date') return <span className="n-card-text">{formatDate(v)}</span>;
  if (col.type === 'checkbox') return <span className="n-card-text">☑ {col.name}</span>;
  return <span className="n-card-text">{String(v)}</span>;
}
