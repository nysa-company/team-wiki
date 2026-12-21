import { useEffect, useMemo, useState } from 'react';
import type { Database } from '../../shared/contract.ts';
import { getDatabase } from './api';
import { cellTitle, type DbEnv } from './dbutil';

/** Titles of the rows a database's relation columns point at (fetched from the target databases; ones the viewer cannot see just do not resolve),
 *  plus the names of attached files. Refetched when the page loads, not on every keystroke. */
export function useDbEnv(db: Database | null): DbEnv {
  const targets = useMemo(() => [...new Set((db?.columns ?? []).filter((c) => c.type === 'relation' && c.relationDb && c.relationDb !== db?.id).map((c) => c.relationDb!))].sort().join(','), [db?.columns, db?.id]);
  const [fetched, setFetched] = useState<Record<string, Database | null>>({});
  useEffect(() => {
    let live = true;
    for (const id of targets ? targets.split(',') : []) getDatabase(id).then((d) => live && setFetched((f) => ({ ...f, [id]: d })), () => live && setFetched((f) => ({ ...f, [id]: null })));
    return () => { live = false; };
  }, [targets]);
  return useMemo(() => {
    const titles = new Map<string, string>(); const rowPage = new Map<string, string>();
    const take = (d: Database | null | undefined) => { for (const r of d?.rows ?? []) { titles.set(r.id, cellTitle(d!, r)); rowPage.set(r.id, d!.pageId); } };
    take(db); Object.values(fetched).forEach(take);
    return { titles, rowPage, files: db?.files ?? {} };
  }, [db, fetched]);
}
