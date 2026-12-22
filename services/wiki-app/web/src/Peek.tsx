import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Block, Database, Row } from '../../shared/contract.ts';
import { CellEditor, type CellCtx } from './Cells';
import { TYPE_ICON } from './dbutil';
import { EmojiPicker } from './emoji';
import { RichEditor } from './Editor';
import { useCloseOnEscape } from './store';
import type { DbApi } from './useDb';
import { tr } from '../../shared/i18n.ts';

export function Peek({ db, row, api, ctx, readOnly, onClose }: { db: Database; row: Row; api: DbApi; ctx: CellCtx; readOnly: boolean; onClose: () => void }) {
  const titleCol = db.columns.find((c) => c.type === 'title')!;
  const [pick, setPick] = useState(false);
  const iconBtn = useRef<HTMLButtonElement>(null);
  useCloseOnEscape(true, onClose);
  const initial = useRef<Block[]>(api.rowContent(row)).current;
  // Portal to <body>: inside the page editor's DOM, its nested-block CSS (indent bars) would leak into this editor.
  return createPortal(
    <div className="n-peek-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="n-peek" role="dialog" aria-label={tr('Vista rápida de la fila')} data-testid="peek">
        <div className="n-peek-bar"><button className="n-iconbtn" aria-label={tr('Cerrar vista rápida')} onClick={onClose}>»</button></div>
        <div className="n-peek-body">
          {db.templates.some((t) => t.id === row.id) && <div className="n-peek-tpl">{tr('Estás editando una plantilla: las filas que crees con ella empiezan así.')}</div>}
          {(row.icon || !readOnly) && <button ref={iconBtn} className="n-peek-icon" disabled={readOnly} aria-label={row.icon ? tr('Cambiar ícono') : tr('Agregar ícono')} onClick={() => setPick(true)}>{row.icon || <span className="n-ghost">{tr('☺ Agregar ícono')}</span>}</button>}
          {pick && <EmojiPicker anchor={iconBtn.current} canRemove={!!row.icon} onClose={() => setPick(false)} onPick={(e) => api.setRowIcon(row.id, e)} />}
          {readOnly ? <h2 className="n-peek-title">{String(row.cells[titleCol.id] ?? '') || tr('Sin título')}</h2> : <input className="n-peek-title" aria-label={tr('Título de la fila')} placeholder={tr('Sin título')} value={String(row.cells[titleCol.id] ?? '')} onChange={(e) => api.setCell(row.id, titleCol.id, e.target.value)} />}
          <div className="n-props">
            {db.columns.filter((c) => c.type !== 'title').map((c) => (
              <div className="n-prop" key={c.id}><div className="n-prop-k"><span className="n-prop-i">{TYPE_ICON[c.type]}</span><span>{c.name}</span></div><div className="n-prop-v"><CellEditor col={c} row={row} ctx={ctx} /></div></div>
            ))}
          </div>
          <hr className="n-peek-hr" />
          <div data-testid="peek-editor">
            <RichEditor key={row.id} initial={initial} editable={!readOnly} pageId={db.pageId} onChange={(ed) => api.queueContent(row.id, () => ed.document as unknown as Block[])} />
          </div>
        </div>
      </aside>
    </div>,
    document.body,
  );
}
