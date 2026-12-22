import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router';
import type { Crumb } from '../../shared/contract.ts';
import { ApiError, duplicatePage, movePage, createPage, deletePage, getMe, getTree, putSettings, searchPages } from './api';
import { MembersModal, PageComments, SharePopover } from './Access';
import { HistoryPanel } from './History';
import { PageView } from './PageView';
import { TrashPopover } from './Trash';
import { SearchPage } from './SearchPage';
import { ChromeCtx, MeCtx, isRestricted, norm, ancestorsOf, lookupPage, navigateTo, parentIdOf, flushAll, refreshTree, siblingsOf, showToast, setMeReloader, refreshMe, setNavigator, setTree, useTree, type Me, type PageMenu, type SaveStatus } from './store';
import { HomeIcon, Marked, PageIcon, Popover, SearchIcon, Toast, TrashIcon, GearIcon, GlobeIcon, LockIcon } from './ui';
import type { TreeItem } from '../../shared/contract.ts';
import { LANGS, lang, tr } from '../../shared/i18n.ts';

const LS_EXP = 'kw.expanded';
const loadExp = (): Set<string> => { try { return new Set(JSON.parse(localStorage.getItem(LS_EXP) ?? '[]')); } catch { return new Set(); } };

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState('');
  const nav = useNavigate();
  useEffect(() => { setNavigator((to) => nav(to)); }, [nav]);
  useEffect(() => {
    Promise.all([getMe(), getTree()]).then(([m, t]) => { setMe(m); setTree(t); setReady(true); setMeReloader(() => void getMe().then(setMe)); }).catch((e) => setErr(e.message ?? tr('Error al cargar')));
  }, []);
  if (err) return <div className="n-fullmsg">{tr('No se pudo cargar la wiki.')} {err}</div>;
  if (!ready || !me) return <div className="n-fullmsg n-faint">{tr('Cargando…')}</div>;
  return <MeCtx.Provider value={me}><Shell /></MeCtx.Provider>;
}

function Shell() {
  const loc = useLocation();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('kw.collapsed') === '1');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [crumbs, setCrumbsState] = useState<{ crumbs: Crumb[]; title: string; icon: string }>({ crumbs: [], title: '', icon: '' });
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [pageNonce, setPageNonce] = useState(0);
  const [moreMenu, setMoreMenu] = useState(false);
  const [pageMenu, setPageMenu] = useState<PageMenu | null>(null);
  const [commentsFor, setCommentsFor] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const shareBtn = useRef<HTMLButtonElement>(null);
  const nav = useNavigate();
  const curPageId = loc.pathname.startsWith('/p/') ? loc.pathname.slice(3) : '';
  useEffect(() => { setMobileOpen(false); setHistoryFor(null); setShareOpen(false); }, [loc.pathname]);
  const trashCurrent = async () => {
    const id = curPageId; const parent = parentIdOf(id);
    await deletePage(id); await refreshTree(); nav(parent ? `/p/${parent}` : '/');
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) return;
      // inside the editor with text selected, Cmd/Ctrl+K is "create link" (the editor handles it)
      const sel = window.getSelection();
      if ((e.target as HTMLElement | null)?.closest?.('.bn-editor') && sel && !sel.isCollapsed) return;
      e.preventDefault(); setSearchOpen(true);
    };
    window.addEventListener('keydown', h, true); return () => window.removeEventListener('keydown', h, true);
  }, []);
  const toggle = () => {
    if (window.matchMedia('(max-width: 820px)').matches) setMobileOpen((v) => !v);
    else setCollapsed((v) => { localStorage.setItem('kw.collapsed', v ? '0' : '1'); return !v; });
  };
  const chrome = useMemo(() => ({ ...crumbs, status, setStatus, setPageMenu, setCrumbs: (c: Crumb[], title: string, icon: string) => setCrumbsState({ crumbs: c, title, icon }) }), [crumbs, status]);
  const me = useContext_Me();
  const option = (k: 'template' | 'fullWidth', label: string) => pageMenu?.editable && <button className="n-menu-item" role="menuitemcheckbox" aria-checked={pageMenu[k]} onClick={() => { setMoreMenu(false); pageMenu.toggle(k); }}><span>{label}</span>{pageMenu[k] && <span>✓</span>}</button>;
  /** Choose the current page as home or archive; choosing it again clears it. */
  const setSpecial = async (k: 'homePageId' | 'archivePageId') => {
    setMoreMenu(false);
    try { await putSettings({ [k]: me.settings[k] === curPageId ? null : curPageId }); refreshMe(); } catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo completar la acción.')); }
  };
  const wikiName = useWikiName();
  useTree(); // re-render when the tree loads/changes: `known` depends on it
  // a /p/ link whose page is not in our tree is a 404 (missing, trashed or restricted): no title, no ··· menu
  const known = !!lookupPage(curPageId);
  const isPage = loc.pathname.startsWith('/p/') && known;
  useEffect(() => { if (curPageId && !known) void refreshTree(); }, [curPageId]); // eslint-disable-line react-hooks/exhaustive-deps -- a page made by someone else after we loaded the tree
  useEffect(() => { document.title = loc.pathname.startsWith('/buscar') ? tr('Búsqueda · {0}', wikiName) : isPage ? `${chrome.title || tr('Sin título')} · ${wikiName}` : wikiName; }, [loc.pathname, isPage, chrome.title, wikiName]);

  return (
    <ChromeCtx.Provider value={chrome}>
      <div className={`n-app${collapsed ? ' collapsed' : ''}${mobileOpen ? ' menu-open' : ''}`}>
        <Sidebar onSearch={() => setSearchOpen(true)} onToggle={toggle} onMembers={() => setMembersOpen(true)} />
        <SideResizer />
        <div className="n-scrim" onClick={() => setMobileOpen(false)} />
        <div className="n-main">
          <header className="n-top">
            <button className="n-iconbtn n-burger" onClick={toggle} aria-label={tr('Abrir menú')}>☰</button>
            <nav className="n-crumbs" aria-label={tr('Ruta')}>
              {isPage ? <>
                {(() => {
                  const cs = chrome.crumbs;
                  const list: (Crumb | null)[] = cs.length + 1 > 3 ? [cs[0], null, cs[cs.length - 1]] : cs;
                  return list.map((c, i) => c
                    ? <span key={c.id} className="n-crumb-wrap"><Link className="n-crumb" to={`/p/${c.id}`}><PageIcon icon={c.icon} size={16} /><span>{c.title || tr('Sin título')}</span>{isRestricted(c.id) && <LockIcon />}</Link><span className="n-crumb-sep">/</span></span>
                    : <span key={`gap${i}`} className="n-crumb-wrap"><span className="n-crumb" title={cs.slice(1, -1).map((x) => x.title || tr('Sin título')).join(' / ')}>…</span><span className="n-crumb-sep">/</span></span>);
                })()}
                <span className="n-crumb cur"><PageIcon icon={chrome.icon} size={16} /><span>{chrome.title || tr('Sin título')}</span>{isRestricted(curPageId) && <LockIcon />}</span>
              </> : <span className="n-crumb cur">{loc.pathname.startsWith('/buscar') ? tr('Búsqueda') : loc.pathname.startsWith('/p/') ? tr('Página no encontrada') : tr('Inicio')}</span>}
            </nav>
            <span className="n-status" aria-live="polite">{isPage && (status === 'saving' ? tr('Guardando…') : status === 'saved' ? tr('Guardado') : status === 'error' ? tr('Error al guardar') : '')}</span>
            {isPage && <button ref={shareBtn} className="n-share-btn" onClick={() => setShareOpen((v) => !v)}>{tr('Compartir')}</button>}
            {isPage && <button ref={moreBtn} className="n-iconbtn n-more" aria-label={tr('Más acciones de la página')} onClick={() => setMoreMenu(true)}>···</button>}
            {shareOpen && <SharePopover pageId={curPageId} hasParent={chrome.crumbs.length > 0} anchor={shareBtn.current} onClose={() => setShareOpen(false)} onChanged={() => { void flushAll().then(() => setPageNonce((n) => n + 1)); }} />}
            {moreMenu && <Popover anchor={moreBtn.current} onClose={() => setMoreMenu(false)} className="n-menu" align="right">
              <button className="n-menu-item" onClick={() => { setMoreMenu(false); setHistoryFor(curPageId); }}>{tr('Historial de versiones')}</button>
              {pageMenu?.editable && <>
                {option('fullWidth', tr('Ancho completo'))}
                {option('template', tr('Usar como plantilla'))}
                <button className="n-menu-item" onClick={() => { setMoreMenu(false); void duplicate(curPageId); }}>{tr('Duplicar página')}</button>
                <button className="n-menu-item" onClick={() => { setMoreMenu(false); setCommentsFor(curPageId); }}>{tr('Comentarios del conector')}</button>
              </>}
              {me.isAdmin && <>
                <button className="n-menu-item" onClick={() => void setSpecial('homePageId')}>{me.settings.homePageId === curPageId ? tr('✓ Página de inicio') : tr('Usar como página de inicio')}</button>
                <button className="n-menu-item" onClick={() => void setSpecial('archivePageId')}>{me.settings.archivePageId === curPageId ? tr('✓ Archivo (sale al final en la búsqueda)') : tr('Usar como archivo')}</button>
              </>}
              {lookupPage(curPageId)?.item.editable && <button className="n-menu-item" onClick={() => { setMoreMenu(false); void trashCurrent(); }}>{tr('Mover a la papelera')}</button>}
            </Popover>}
          </header>
          <main className="n-content">
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/p/:id" element={<PageRoute nonce={pageNonce} />} />
              <Route path="/buscar" element={<SearchPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </main>
        </div>
        {historyFor && <HistoryPanel pageId={historyFor} onClose={() => setHistoryFor(null)} onRestored={() => { setHistoryFor(null); setPageNonce((n) => n + 1); void refreshTree(); }} />}
        {commentsFor && <PageComments pageId={commentsFor} onClose={() => setCommentsFor(null)} />}
        {membersOpen && <MembersModal onClose={() => setMembersOpen(false)} />}
        {searchOpen && <SearchModal onClose={() => setSearchOpen(false)} />}
        <Toast />
      </div>
    </ChromeCtx.Provider>
  );
}

/** Copies the page with its subpages next to the original and opens the copy. */
async function duplicate(id: string) {
  try { await flushAll(); const p = await duplicatePage(id); await refreshTree(); navigateTo(`/p/${p.id}`); }
  catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo duplicar la página.')); }
}

const SIDE = { min: 200, max: 480, base: 240, key: 'kw.sideWidth' };
const clampSide = (w: number) => Math.min(SIDE.max, Math.max(SIDE.min, Math.round(w || SIDE.base)));

/** Drag the sidebar's edge, or use the arrow keys; double-click resets. Sets a CSS variable, so dragging never re-renders the page. */
function SideResizer() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(() => clampSide(Number(localStorage.getItem(SIDE.key))));
  useLayoutEffect(() => { ref.current!.parentElement!.style.setProperty('--side-w', `${w}px`); }, [w]);
  const save = (n: number) => { setW(clampSide(n)); localStorage.setItem(SIDE.key, String(clampSide(n))); };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget, x0 = e.clientX, w0 = el.previousElementSibling!.getBoundingClientRect().width;
    const move = (ev: PointerEvent) => save(w0 + ev.clientX - x0);
    el.setPointerCapture(e.pointerId);
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', () => el.removeEventListener('pointermove', move), { once: true });
  };
  const step: Record<string, number> = { ArrowLeft: -16, ArrowRight: 16 };
  return <div ref={ref} className="n-side-resize" role="separator" aria-orientation="vertical" tabIndex={0} aria-label={tr('Ajustar el ancho del menú')} title={tr('Arrastra para ajustar el ancho; doble clic para restablecer')}
    aria-valuemin={SIDE.min} aria-valuemax={SIDE.max} aria-valuenow={w} onPointerDown={down} onDoubleClick={() => save(SIDE.base)}
    onKeyDown={(e) => { if (step[e.key]) { e.preventDefault(); save(w + step[e.key]); } }} />;
}

function PageRoute({ nonce }: { nonce: number }) { const { id } = useParams(); return <PageView key={`${id}:${nonce}`} id={id!} />; }

function Home() {
  const me = useContext_Me();
  const tree = useTree();
  const target = me.homePageId ?? tree[0]?.id;
  if (target) return <Navigate to={`/p/${target}`} replace />;
  return <div className="n-fullmsg n-faint">{tr('Aún no hay páginas. Crea la primera con «Nueva página».')}</div>;
}
import { useMe as useContext_Me, useWikiName } from './store';

function Sidebar({ onSearch, onToggle, onMembers }: { onSearch: () => void; onToggle: () => void; onMembers: () => void }) {
  const tree = useTree();
  const me = useContext_Me();
  const wikiName = useWikiName();
  const nav = useNavigate();
  const loc = useLocation();
  const curId = loc.pathname.startsWith('/p/') ? loc.pathname.slice(3) : '';
  const [exp, setExp] = useState<Set<string>>(loadExp);
  const [trashOpen, setTrashOpen] = useState(false);
  const trashBtn = useRef<HTMLButtonElement>(null);
  const persist = (s: Set<string>) => { localStorage.setItem(LS_EXP, JSON.stringify([...s])); setExp(s); };
  const toggleExp = (id: string) => { const s = new Set(exp); if (s.has(id)) s.delete(id); else s.add(id); persist(s); };
  // open the ancestors of the current page so it is visible
  useEffect(() => {
    if (!curId) return;
    const anc = ancestorsOf(curId).filter((a) => !exp.has(a));
    if (anc.length) persist(new Set([...exp, ...anc]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curId, tree]);
  // a deep link into a long tree: bring the current row into view once its ancestors are open
  useEffect(() => { const t = setTimeout(() => document.querySelector(`.n-tree-row[data-page="${curId}"]`)?.scrollIntoView({ block: 'nearest' }), 60); return () => clearTimeout(t); }, [curId]);
  expandHook = (id) => persist(new Set([...exp, id]));

  const addPage = async (parentId: string | null) => {
    const p = await createPage({ parentId, title: '' });
    await refreshTree();
    if (parentId) persist(new Set([...exp, parentId]));
    nav(`/p/${p.id}`, { state: { focusTitle: true } });
  };
  const trash = async (id: string) => {
    const parent = parentIdOf(id);
    await deletePage(id); await refreshTree();
    if (curId === id || ancestorsOf(curId).includes(id)) nav(parent ? `/p/${parent}` : '/');
  };
  return (
    <aside className="n-side" aria-label={tr('Barra lateral')}>
      <div className="n-ws">
        <span className="n-ws-k">{(me.orgName || 'W').charAt(0).toUpperCase()}</span><span className="n-ws-t">{wikiName}</span>
        <button className="n-iconbtn n-ws-close" aria-label={tr('Cerrar menú')} onClick={onToggle}>«</button>
      </div>
      <button className="n-side-row" onClick={onSearch}><span className="n-side-i n-mono"><SearchIcon /></span><span className="n-side-t">{tr('Buscar')}</span></button>
      <Link className={`n-side-row${loc.pathname === '/' ? ' on' : ''}`} to="/"><span className="n-side-i n-mono"><HomeIcon /></span><span className="n-side-t">{tr('Inicio')}</span></Link>
      <div className="n-side-label">Wiki</div>
      <div className="n-tree" role="tree">
        {tree.map((t) => <TreeRow key={t.id} item={t} depth={0} exp={exp} toggle={toggleExp} curId={curId} onAdd={addPage} onTrash={trash} />)}
      </div>
      {me.canEdit && <button className="n-side-row n-side-new" onClick={() => void addPage(null)}><span className="n-side-i">＋</span><span className="n-side-t">{tr('Nueva página')}</span></button>}
      {me.isAdmin && <button className="n-side-row" onClick={onMembers}><span className="n-side-i n-mono"><GearIcon /></span><span className="n-side-t">{tr('Configuración y miembros')}</span></button>}
      {me.canEdit && <>
        <button ref={trashBtn} className="n-side-row" onClick={() => setTrashOpen(true)}><span className="n-side-i n-mono"><TrashIcon /></span><span className="n-side-t">{tr('Papelera')}</span></button>
        {trashOpen && <TrashPopover anchor={trashBtn.current} onClose={() => setTrashOpen(false)} />}
      </>}
      <label className="n-side-row n-side-lang"><span className="n-side-i n-mono"><GlobeIcon /></span>
        <select className="n-side-t" aria-label={tr('Idioma')} value={lang()} onChange={(e) => void setLang(e.target.value)}>{Object.entries(LANGS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
      </label>
    </aside>
  );
}

/** Texts are read when the page loads, so save what is pending and reload. */
async function setLang(l: string) {
  await flushAll();
  document.cookie = `kw_lang=${l}; Path=/; Max-Age=31536000; SameSite=Lax`;
  window.location.reload();
}

let dragPage: string | null = null;
let expandHook: ((id: string) => void) | null = null; // set by the Sidebar: open a folder after something is dropped into it
type DropAt = 'before' | 'in' | 'after' | null;
async function dropPage(id: string, target: TreeItem, at: 'before' | 'in' | 'after') {
  if (id === target.id || ancestorsOf(target.id).includes(id)) return;
  let parentId: string | null; let afterId: string | null;
  if (at === 'in') { parentId = target.id; const kids = siblingsOf(target.id); afterId = kids.length ? kids[kids.length - 1].id : null; }
  else {
    parentId = parentIdOf(target.id);
    const sibs = siblingsOf(parentId).filter((x) => x.id !== id);
    const i = sibs.findIndex((x) => x.id === target.id);
    afterId = at === 'after' ? target.id : i > 0 ? sibs[i - 1].id : null;
  }
  try { await movePage(id, parentId, afterId); await refreshTree(); if (parentId) expandHook?.(parentId); }
  catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo mover la página.')); }
}

function TreeRow({ item, depth, exp, toggle, curId, onAdd, onTrash }: { item: TreeItem; depth: number; exp: Set<string>; toggle: (id: string) => void; curId: string; onAdd: (p: string) => void; onTrash: (id: string) => void }) {
  const open = exp.has(item.id);
  const canEdit = !!item.editable;
  const [menu, setMenu] = useState(false);
  const mbtn = useRef<HTMLButtonElement>(null);
  const has = item.children.length > 0;
  const [drop, setDrop] = useState<DropAt>(null);
  const zone = (e: React.DragEvent<HTMLElement>): DropAt => { const r = e.currentTarget.getBoundingClientRect(); const y = (e.clientY - r.top) / r.height; return y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'in'; };
  return (
    <div role="treeitem" aria-expanded={has ? open : undefined}>
      <div className={`n-side-row n-tree-row${curId === item.id ? ' on' : ''}${drop ? ` drop-${drop}` : ''}`} data-page={item.id}
        draggable={canEdit} onDragStart={(e) => { dragPage = item.id; e.dataTransfer.setData('text/plain', item.id); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { dragPage = null; setDrop(null); }}
        onDragOver={(e) => { if (!dragPage || dragPage === item.id) return; e.preventDefault(); setDrop(zone(e)); }} onDragLeave={() => setDrop(null)}
        onDrop={(e) => { e.preventDefault(); const at = zone(e); setDrop(null); if (dragPage && at) void dropPage(dragPage, item, at); dragPage = null; }} style={{ marginLeft: `calc(var(--row-inset) + ${depth} * var(--tree-indent))`, width: `calc(100% - 2 * var(--row-inset) - ${depth} * var(--tree-indent))` }}>
        {has
          ? <button className={`n-iconslot${open ? ' open' : ''}`} aria-label={open ? tr('Contraer {0}', item.title || tr('página')) : tr('Expandir {0}', item.title || tr('página'))} onClick={() => toggle(item.id)}>
              <span className="n-slot-icon"><PageIcon icon={item.icon} /></span>
              <span className="n-slot-chev"><svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden><path d="M4 2.5 8.5 6 4 9.5z" /></svg></span>
            </button>
          : <Link className="n-iconslot" tabIndex={-1} aria-hidden to={`/p/${item.id}`}><span className="n-slot-icon"><PageIcon icon={item.icon} /></span></Link>}
        <Link className="n-tree-link" to={`/p/${item.id}`}><span className="n-side-t">{item.title || tr('Sin título')}</span>{(item as { restricted?: boolean }).restricted && <LockIcon />}</Link>
        {canEdit && <span className="n-tree-actions">
          <button ref={mbtn} className="n-iconbtn" aria-label={tr('Más acciones de {0}', item.title || tr('página'))} onClick={() => setMenu(true)}>···</button>
          <button className="n-iconbtn" aria-label={tr('Agregar subpágina a {0}', item.title || tr('página'))} onClick={() => onAdd(item.id)}>＋</button>
        </span>}
        {menu && <Popover anchor={mbtn.current} onClose={() => setMenu(false)} className="n-menu">
          <button className="n-menu-item" onClick={() => { setMenu(false); onAdd(item.id); }}>{tr('Nueva subpágina')}</button>
          <button className="n-menu-item" onClick={() => { setMenu(false); void duplicate(item.id); }}>{tr('Duplicar página')}</button>
          <button className="n-menu-item" onClick={() => { setMenu(false); onTrash(item.id); }}>{tr('Mover a la papelera')}</button>
        </Popover>}
      </div>
      {open && has && <div role="group">{item.children.map((c) => <TreeRow key={c.id} item={c} depth={depth + 1} exp={exp} toggle={toggle} curId={curId} onAdd={onAdd} onTrash={onTrash} />)}</div>}
    </div>
  );
}

type Hit = { id: string; title: string; icon: string; path: string; snippet: string; rowId?: string };
function SearchModal({ onClose }: { onClose: () => void }) {
  const wikiName = useWikiName();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [sel, setSel] = useState(0);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    if (!q.trim()) { setHits([]); return; }
    const n = ++seq.current; setLoading(true);
    const t = setTimeout(() => searchPages(q.trim()).then((r) => { if (n === seq.current) { setHits(r); setSel(0); setLoading(false); } }).catch(() => setLoading(false)), 150);
    return () => clearTimeout(t);
  }, [q]);
  const go = useCallback((h?: Hit) => { onClose(); nav(h ? `/p/${h.id}` : `/buscar?q=${encodeURIComponent(q)}`); }, [nav, onClose, q]);
  const key = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(hits.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); go(hits[sel]); }
  };
  return (
    <div className="n-modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="n-search" role="dialog" aria-label={tr('Buscar')} onKeyDown={key}>
        <div className="n-search-in"><span className="n-faint">🔍</span><input autoFocus aria-label={tr('Buscar en la wiki')} placeholder={tr('Buscar en {0}…', wikiName)} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <div className="n-search-list" role="listbox">
          {hits.map((h, i) => (
            <button key={h.rowId ?? h.id} role="option" aria-selected={i === sel} ref={i === sel ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined} className={`n-search-row${i === sel ? ' sel' : ''}`} onMouseMove={() => setSel(i)} onClick={() => go(h)}>
              <span className="n-side-i"><PageIcon icon={h.icon} /></span><span className="n-search-t"><Marked text={h.title || tr('Sin título')} q={q} /></span><span className="n-search-p">{h.path}</span>
              {h.snippet && !norm(h.title).includes(norm(q.trim().split(/\s+/)[0] ?? '')) && <span className="n-search-s"><Marked text={h.snippet} q={q} /></span>}
            </button>
          ))}
          {q.trim() && !loading && hits.length === 0 && <div className="n-empty">{tr('Sin resultados')}</div>}
          {!q.trim() && <div className="n-empty">{tr('Escribe para buscar páginas')}</div>}
        </div>
      </div>
    </div>
  );
}
export { navigateTo };
