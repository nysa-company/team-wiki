import { useEffect, useMemo, useRef, useState } from 'react';
import type { Block, DatabaseSummary, DbView, SyncedBlock } from '../../shared/contract.ts';
import { embedOf } from '../../shared/embed.ts';
import { tr } from '../../shared/i18n.ts';
import { ApiError, getSynced, listDatabases, patchSynced } from './api';
import { DatabaseView } from './Database';
import { RichEditor } from './Editor';
import type { WikiEditor } from './schema';
import { CONFLICT_TEXT, Saver, hideToast, navigateTo, norm, showToast, uid, useChrome } from './store';
import { PageIcon, Popover } from './ui';

type B<P> = { block: { id: string; props: P }; editor: WikiEditor };
const setProps = (editor: WikiEditor, id: string, props: object) => { if (editor.getBlock(id)) editor.updateBlock(id, { props } as never); };

// ───────── table of contents ─────────
type Head = { id: string; level: number; text: string };
function headings(blocks: Block[], out: Head[] = []): Head[] {
  for (const b of blocks) {
    if (b.type === 'heading') {
      const text = (b.content as { type: string; text?: string; content?: { text?: string }[] }[] ?? []).map((x) => (x.type === 'link' ? (x.content ?? []).map((y) => y.text ?? '').join('') : x.text ?? '')).join('').trim();
      if (text) out.push({ id: b.id!, level: Number((b.props as { level?: number }).level ?? 1), text });
    }
    headings(b.children ?? [], out);
  }
  return out;
}
export function TocBlock({ editor }: { editor: WikiEditor }) {
  const read = () => headings(editor.document as unknown as Block[]);
  const [list, setList] = useState(read);
  useEffect(() => { setList(read()); return editor.onChange(() => setList((old) => { const n = read(); return JSON.stringify(n) === JSON.stringify(old) ? old : n; })); }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps
  const top = Math.min(...list.map((h) => h.level));
  return (
    <nav className="n-toc" contentEditable={false} aria-label={tr('Índice')} data-testid="toc">
      {list.length === 0 && <span className="n-faint">{tr('Agrega títulos a la página para ver aquí el índice.')}</span>}
      {list.map((h) => <button key={h.id} type="button" style={{ paddingLeft: 6 + (h.level - top) * 22 }} onClick={() => editor.domElement?.querySelector(`[data-id="${CSS.escape(h.id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}><span>{h.text}</span></button>)}
    </nav>
  );
}

// ───────── embed ─────────
export function EmbedBlock({ block, editor }: B<{ url: string }>) {
  const { url } = block.props;
  const [v, setV] = useState('');
  const [bad, setBad] = useState(false);
  if (!url) {
    if (!editor.isEditable) return null;
    const save = () => {
      let u: URL | null = null; try { u = new URL(v.trim()); } catch { /* not a link */ }
      if (u?.protocol === 'https:') setProps(editor, block.id, { url: u.href }); else setBad(true);
    };
    return <form className="n-embed-new" contentEditable={false} onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input className="n-input" autoFocus aria-label={tr('Enlace para insertar')} placeholder={tr('Pega un enlace https://…')} value={v} onChange={(e) => { setV(e.target.value); setBad(false); }} />
      <button className="n-btn-primary" type="submit" disabled={!v.trim()}>{tr('Insertar')}</button>
      <div className={bad ? 'n-embed-bad' : 'n-faint'} role={bad ? 'alert' : undefined}>{bad ? tr('Ese enlace no es válido. Debe empezar con https://') : tr('YouTube, Vimeo, Loom, Figma, Google Docs, Hojas, Presentaciones o Drive.')}</div>
    </form>;
  }
  const e = embedOf(url);
  const safe = /^https:\/\//i.test(url) ? url : undefined; // the address can come from the API: never a javascript: link
  const link = <a className="n-embed-link" href={safe} target="_blank" rel="noreferrer noopener" onClick={(ev) => { ev.preventDefault(); if (safe) window.open(safe, '_blank', 'noopener,noreferrer'); }}>↗ {url.replace(/^https:\/\/(www\.)?/, '')}</a>;
  return <div className="n-embed" contentEditable={false} data-testid="embed">
    {e && <iframe className={e.video ? 'n-embed-video' : 'n-embed-doc'} src={e.src} title={tr('Contenido de {0}', e.name)} loading="lazy" allowFullScreen referrerPolicy="strict-origin-when-cross-origin"
      allow="fullscreen; encrypted-media; picture-in-picture; clipboard-write" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms allow-presentation" />}
    {link}
  </div>;
}

// ───────── the same database on another page ─────────
const parseViews = (s: string): DbView[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string' && typeof x.type === 'string') : []; } catch { return []; } };
export function LinkedDatabaseBlock({ block, editor }: B<{ databaseId: string; views: string }>) {
  const { databaseId, views } = block.props;
  const parsed = useMemo(() => { const v = parseViews(views); return v.length ? v : [{ id: 'v1', name: tr('Tabla'), type: 'table' as const }]; }, [views]);
  const [list, setList] = useState<DatabaseSummary[] | null>(null);
  const [q, setQ] = useState('');
  useEffect(() => { if (!databaseId && editor.isEditable) listDatabases().then(setList, () => setList([])); }, [databaseId, editor]);
  if (databaseId) return <DatabaseView databaseId={databaseId} linked={{ views: parsed, editable: editor.isEditable, setViews: (v) => setProps(editor, block.id, { views: JSON.stringify(v) }) }} />;
  if (!editor.isEditable) return null;
  const name = (d: DatabaseSummary) => d.title || d.pageTitle || tr('Sin título');
  const hits = (list ?? []).filter((d) => norm(`${d.title} ${d.pageTitle}`).includes(norm(q.trim())));
  return <div className="n-link-db" data-testid="linked-pick">
    <input className="n-input" autoFocus aria-label={tr('Buscar una base de datos')} placeholder={tr('Buscar una base de datos…')} value={q} onChange={(e) => setQ(e.target.value)} />
    <div className="n-link-db-list">
      {list === null ? <div className="n-empty">{tr('Cargando…')}</div> : hits.length === 0 ? <div className="n-empty">{tr('Sin resultados')}</div>
        : hits.slice(0, 50).map((d) => <button key={d.id} type="button" className="n-menu-item" onClick={() => setProps(editor, block.id, { databaseId: d.id, views: JSON.stringify([{ id: uid(), name: tr('Tabla'), type: 'table' }]) })}>▦ <span>{name(d)}</span>{d.pageTitle && d.pageTitle !== name(d) && <span className="n-faint">{d.pageTitle}</span>}</button>)}
    </div>
  </div>;
}

// ───────── synced block ─────────
const synced = new Map<string, Set<(b: SyncedBlock) => void>>(); // copies of the same block on this page
export const SYNC_CLIP = /^\s*wiki-synced:([\w-]{8,64})\s*$/;

export function SyncedView({ block, editor }: B<{ syncId: string }>) {
  const id = block.props.syncId;
  const [data, setData] = useState<SyncedBlock | null>(null);
  const [gone, setGone] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [menu, setMenu] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const saver = useRef<Saver | null>(null);
  const live = useRef<() => Block[]>(() => []);
  const { setStatus } = useChrome();
  const load = () => {
    getSynced(id).then((d) => {
      saver.current?.dispose();
      live.current = () => d.content;
      saver.current = new Saver(async (patch, version, ka) => { const r = await patchSynced(id, { version, ...patch }, ka); for (const f of synced.get(id) ?? []) f(r); return r; }, d.version, setStatus,
        () => { setStatus('error'); showToast(CONFLICT_TEXT, { label: tr('Recargar'), run: () => { hideToast(); load(); } }); });
      setData(d); setNonce((n) => n + 1);
    }).catch((e) => { if (e instanceof ApiError) setGone(true); else throw e; });
  };
  useEffect(() => {
    if (!id) { setGone(true); return; }
    load();
    // another copy on this page saved: show it, unless this is the one that saved or it is being edited
    const f = (b: SyncedBlock) => { const s = saver.current; if (!s || s.dirty || s.version >= b.version) return; s.version = b.version; live.current = () => b.content; setData(b); setNonce((n) => n + 1); };
    const set = synced.get(id) ?? new Set(); synced.set(id, set.add(f));
    return () => { set.delete(f); saver.current?.dispose(); };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (gone) return <div className="n-sync n-sync-off n-faint" contentEditable={false}>{tr('Este bloque sincronizado no está disponible: su página está en la papelera o no tienes acceso.')}</div>;
  if (!data) return <div className="n-sync" contentEditable={false}><div className="n-skel" style={{ height: 24 }} /></div>;
  const unsync = async () => {
    setMenu(false); await saver.current?.flush();
    const strip = (b: Block): object => ({ ...b, id: undefined, children: (b.children ?? []).map(strip) });
    const blocks = live.current().map(strip);
    editor.replaceBlocks([block.id], (blocks.length ? blocks : [{ type: 'paragraph' }]) as never);
  };
  const others = data.pages.length;
  return (
    <div className={`n-sync${editor.isEditable ? ' n-sync-ed' : ''}`} contentEditable={false} data-testid="synced">
      {editor.isEditable && <button ref={btn} type="button" className="n-sync-tag" onClick={() => setMenu(true)}>{others > 1 ? tr('Sincronizado en {0} páginas', others) : tr('Bloque sincronizado')} ▾</button>}
      {menu && <Popover anchor={btn.current} onClose={() => setMenu(false)} className="n-menu" align="right" width={260}>
        <button className="n-menu-item" onClick={() => { setMenu(false); void navigator.clipboard.writeText(`wiki-synced:${id}`).then(() => showToast(tr('Copiado. Pégalo en otra página para ver ahí el mismo contenido.')), () => showToast(tr('No se pudo copiar.'))); }}>{tr('Copiar para pegar en otra página')}</button>
        <button className="n-menu-item" onClick={() => void unsync()}>{tr('Dejar de sincronizar aquí')}</button>
        <div className="n-menu-h">{tr('Aparece en')}</div>
        {data.pages.map((p) => <button key={p.id} className="n-menu-item" onClick={() => navigateTo(`/p/${p.id}`)}><PageIcon icon={p.icon} /> <span>{p.title || tr('Sin título')}</span>{p.id === data.pageId && <span className="n-faint">{tr('original')}</span>}</button>)}
      </Popover>}
      <RichEditor key={nonce} initial={data.content} editable={editor.isEditable && !data.readOnly} pageId={data.pageId} nested={id}
        /* outside the page's editor: over a menu drawn inside it, the page's own ⠿ would take over and act on the whole block */
        menus={editor.domElement?.closest('.bn-container')?.parentElement?.querySelector<HTMLElement>(':scope > .n-nested-ui')}
        onChange={(ed) => { live.current = () => ed.document as unknown as Block[]; saver.current!.queue({ content: () => live.current() }); }} />
    </div>
  );
}
