import { useEffect, useMemo, useState } from 'react';
import type { TrashItem } from '../../shared/contract.ts';
import { getTrash, restorePageFromTrash } from './api';
import { fmtDateTime, localPart, norm, refreshTree, showToast } from './store';
import { PageIcon, Popover } from './ui';

export function TrashPopover({ anchor, onClose }: { anchor: HTMLElement | null; onClose: () => void }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [q, setQ] = useState('');
  useEffect(() => { getTrash().then(setItems); }, []);
  const shown = useMemo(() => (items ?? []).filter((i) => !q || norm(i.title).includes(norm(q))), [items, q]);
  const restore = async (i: TrashItem) => {
    try { await restorePageFromTrash(i.id); setItems((l) => (l ?? []).filter((x) => x.id !== i.id)); await refreshTree(); }
    catch { showToast('No se pudo restaurar la página.'); }
  };
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-trash" width={380}>
      <input className="n-input n-trash-q" autoFocus aria-label="Buscar en la papelera" placeholder="Buscar en la papelera…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="n-trash-list">
        {items === null && <div className="n-empty">Cargando…</div>}
        {items && shown.length === 0 && <div className="n-empty">{items.length ? 'Sin resultados' : 'La papelera está vacía'}</div>}
        {shown.map((i) => (
          <div className="n-trash-row" key={i.id}>
            <span className="n-side-i"><PageIcon icon={i.icon} /></span>
            <div className="n-trash-t"><div className="n-trash-title">{i.title || 'Sin título'}</div><div className="n-trash-sub">{[i.parentTitle, `${localPart(i.deletedBy)} · ${fmtDateTime(i.deletedAt)}`].filter(Boolean).join(' · ')}</div></div>
            <button className="n-iconbtn" aria-label={`Restaurar ${i.title || 'página'}`} title="Restaurar" onClick={() => void restore(i)}>↩</button>
          </div>
        ))}
      </div>
    </Popover>
  );
}
