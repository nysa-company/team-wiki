import { useEffect, useState } from 'react';
import type { Page, VersionDetail, VersionInfo } from '../../shared/contract.ts';
import { ApiError, getPage, getVersion, getVersions, restoreVersion } from './api';
import { RichEditor } from './Editor';
import { CONFLICT_TEXT, fmtDateTime, flushAll, localPart, showToast, useCloseOnEscape } from './store';
import { tr } from '../../shared/i18n.ts';

export function HistoryPanel({ pageId, onClose, onRestored }: { pageId: string; onClose: () => void; onRestored: () => void }) {
  const [page, setPage] = useState<Page | null>(null);
  const [list, setList] = useState<VersionInfo[] | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [busy, setBusy] = useState(false);
  useCloseOnEscape(true, onClose);
  useEffect(() => {
    let live = true;
    (async () => { await flushAll(); const [p, v] = await Promise.all([getPage(pageId), getVersions(pageId)] as const); if (live) { setPage(p); setList(v); } })();
    return () => { live = false; };
  }, [pageId]);
  useEffect(() => {
    setDetail(null);
    if (sel !== null) getVersion(pageId, sel).then(setDetail);
  }, [pageId, sel]);
  const canRestore = page && !page.readOnly;
  const restore = async () => {
    if (!detail || !page) return;
    setBusy(true);
    try {
      await flushAll();
      const cur = await getPage(pageId);
      await restoreVersion(pageId, cur.version, detail.n);
      onRestored();
    } catch (e) {
      setBusy(false);
      showToast(e instanceof ApiError && e.conflict ? CONFLICT_TEXT : tr('No se pudo restaurar la versión.'));
    }
  };
  return (
    <aside className="n-history" role="dialog" aria-label={tr('Historial de versiones')} data-testid="history">
      <div className="n-history-head"><b>{tr('Historial de versiones')}</b><button className="n-iconbtn" aria-label={tr('Cerrar historial')} onClick={onClose}>×</button></div>
      <div className="n-history-list" role="listbox" aria-label={tr('Versiones')}>
        {list === null && <div className="n-empty">{tr('Cargando…')}</div>}
        {list?.length === 0 && <div className="n-empty">{tr('Aún no hay versiones anteriores.')}</div>}
        {list?.map((v) => (
          <button key={v.n} role="option" aria-selected={sel === v.n} data-n={v.n} className={`n-history-row${sel === v.n ? ' sel' : ''}`} onClick={() => setSel(v.n)}>
            <span className="n-history-date">{fmtDateTime(v.updatedAt)}</span>
            <span className="n-history-by">{localPart(v.updatedBy) || '—'}</span>
          </button>
        ))}
      </div>
      <div className="n-history-preview">
        {sel === null && <div className="n-empty">{tr('Elige una versión para verla.')}</div>}
        {sel !== null && !detail && <div className="n-empty">{tr('Cargando…')}</div>}
        {detail && <>
          <div className="n-history-title">{detail.icon} {detail.title || tr('Sin título')}</div>
          <div className="n-history-body" data-testid="history-preview"><RichEditor key={detail.n} initial={detail.content} editable={false} pageId={pageId} /></div>
        </>}
      </div>
      {canRestore && <div className="n-history-foot"><button className="n-btn-primary" disabled={!detail || busy} onClick={() => void restore()}>{tr('Restaurar esta versión')}</button></div>}
    </aside>
  );
}
