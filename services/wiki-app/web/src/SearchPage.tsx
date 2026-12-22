import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { searchPages } from './api';
import { Marked, PageIcon } from './ui';
import { tr } from '../../shared/i18n.ts';

export function SearchPage() {
  const [sp] = useSearchParams();
  const q = sp.get('q') ?? '';
  const [hits, setHits] = useState<Awaited<ReturnType<typeof searchPages>> | null>(null);
  useEffect(() => { setHits(null); if (q.trim()) searchPages(q.trim(), true).then(setHits).catch(() => setHits([])); else setHits([]); }, [q]);
  return (
    <article className="n-page">
      <h1 className="n-title-static">{tr('Resultados para «{0}»', q)}</h1>
      {hits === null ? <div className="n-faint">{tr('Buscando…')}</div> : hits.length === 0 ? <div className="n-faint">{tr('Sin resultados.')}</div> : hits.map((h) => (
        <Link key={h.rowId ?? h.id} className="n-result" to={`/p/${h.id}`}>
          <div className="n-result-h"><PageIcon icon={h.icon} /><b><Marked text={h.title || tr('Sin título')} q={q} /></b><span className="n-search-p">{h.path}</span></div>
          {h.snippet && <div className="n-result-s"><Marked text={h.snippet} q={q} /></div>}
        </Link>
      ))}
    </article>
  );
}
