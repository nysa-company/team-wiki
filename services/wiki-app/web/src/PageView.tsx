import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import type { Block, Crumb, Page } from '../../shared/contract.ts';
import { ApiError, applyTemplate, getPage, getTemplates, patchPage, setPageOptions } from './api';
import { EmojiPicker } from './emoji';
import { RichEditor } from './Editor';
import { mergeBlocks, mergeProps, mergeValue, sig, withIds } from './merge';
import type { WikiEditor } from './schema';
import { CONFLICT_TEXT, Saver, patchTreeItem, refreshTree, showToast, useChrome, hideToast, type SaveStatus, useLabel } from './store';
import { DateValue } from './Cells';
import { PageIcon, Popover } from './ui';
import { tr } from '../../shared/i18n.ts';

function mentionedIds(blocks: unknown[], out = new Set<string>()): Set<string> {
  for (const b of blocks as { content?: unknown; children?: unknown[] }[]) {
    if (Array.isArray(b.content)) for (const c of b.content as { type?: string; props?: { pageId?: string }; content?: unknown }[]) if (c.type === 'pageMention' && c.props?.pageId) out.add(c.props.pageId);
    if (b.children) mentionedIds(b.children, out);
  }
  return out;
}

const isBlank = (blocks: { type: string; content?: unknown; children?: unknown[] }[]) => blocks.every((b) => b.type === 'paragraph' && !(Array.isArray(b.content) && b.content.length) && !b.children?.length);

export function PageView({ id }: { id: string }) {
  const [page, setPage] = useState<Page | null>(null);
  const [missing, setMissing] = useState(false);
  const [nonce, setNonce] = useState(0);
  useEffect(() => { setPage(null); setMissing(false); getPage(id).then(setPage).catch((e) => { if (e instanceof ApiError && e.status === 404) setMissing(true); else throw e; }); }, [id, nonce]);
  if (missing) return <div className="n-fullmsg" data-testid="not-found"><h2>{tr('No encontramos esta página')}</h2><div className="n-faint">{tr('Puede que el enlace sea incorrecto o que no tengas acceso.')}</div><p><Link to="/">{tr('Ir a Inicio')}</Link></p></div>;
  if (!page) return <div className="n-page"><div className="n-skel" style={{ width: '50%', height: 40, marginTop: 80 }} /><div className="n-skel" style={{ width: '90%' }} /><div className="n-skel" style={{ width: '75%' }} /></div>;
  return <PageBody key={`${page.id}:${nonce}`} page={page} reload={() => setNonce((n) => n + 1)} />;
}

const STATES: { v: string; c: string }[] = [{ v: 'Vigente', c: 'green' }, { v: 'Borrador', c: 'gray' }, { v: 'Por revisar', c: 'yellow' }, { v: 'Desactualizada', c: 'red' }];
const PROP_ICON: Record<string, string> = { Estado: '◉', Dueño: '👤', Revisado: '📅' };

function PageBody({ page, reload }: { page: Page; reload: () => void }) {
  const chrome = useChrome();
  const loc = useLocation();
  const editable = !page.readOnly;
  const [title, setTitle] = useState(page.title);
  const [icon, setIcon] = useState(page.icon);
  const [props, setProps] = useState(page.props);
  const [mentioned, setMentioned] = useState(() => mentionedIds(page.content));
  const [iconPick, setIconPick] = useState(false);
  const iconBtn = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editorWrap = useRef<HTMLDivElement>(null);
  const contentRef = useRef<Block[] | null>(null);
  const editorRef = useRef<WikiEditor | null>(null);
  const initial = useRef(withIds(page.content)).current; // the editor keeps these ids, so blocks can be matched in a merge
  // What the server had when we last agreed (load or last successful save): the common ancestor for a 3-way merge.
  const base = useRef({ content: initial as Block[], title: page.title, icon: page.icon, props: page.props });

  const setStatus = chrome.setStatus;
  const saver = useRef<Saver | null>(null);
  if (!saver.current) {
    saver.current = new Saver(
      async (patch, version, keepalive) => { const r = await patchPage(page.id, { version, ...patch }, keepalive); base.current = { ...base.current, ...patch }; return r; },
      page.version,
      (s: SaveStatus) => setStatus(s),
      () => { setStatus('error'); showToast(CONFLICT_TEXT, { label: tr('Recargar'), run: () => { hideToast(); reload(); } }); },
    );
  }
  // 409: merge the other writer's changes into what we are saving; only a clash on the same block/field falls back to the reload toast.
  saver.current.resolve = (cur, patch) => {
    const b = base.current, ed = editorRef.current, c = cur as unknown as Page;
    const local = withIds((patch.content as Block[] | undefined) ?? b.content, b.content), server = withIds(c.content, b.content);
    const content = mergeBlocks(withIds(b.content), local, server);
    const t = mergeValue(b.title, (patch.title as string | undefined) ?? b.title, c.title), i = mergeValue(b.icon, (patch.icon as string | undefined) ?? b.icon, c.icon);
    const p = mergeProps(b.props, (patch.props as Page['props'] | undefined) ?? b.props, c.props);
    if (!content || !ed || !t || !i || !p) return false;
    // Apply only what the other writer changed, so the cursor and anything typed meanwhile stay put.
    const L = new Map(local.map((x) => [x.id, x])), M = new Set(content.map((x) => x.id));
    for (const m of content) { const l = L.get(m.id), e = ed.getBlock(m.id); if (l && e && sig(l) !== sig(m) && sig(e) === sig(l)) ed.updateBlock(m.id, m as never); }
    const gone = local.filter((l) => !M.has(l.id) && ed.getBlock(l.id) && sig(ed.getBlock(l.id)) === sig(l));
    if (gone.length) ed.removeBlocks(gone.map((g) => g.id));
    let prev: string | null = null;
    for (const m of content) {
      if (!L.has(m.id) && !ed.getBlock(m.id)) { if (prev) ed.insertBlocks([m as never], prev, 'after'); else ed.insertBlocks([m as never], ed.document[0], 'before'); }
      if (ed.getBlock(m.id)) prev = m.id;
    }
    if (!('title' in patch) && c.title !== b.title) { setTitle(c.title); patchTreeItem(page.id, { title: c.title }); }
    if (!('icon' in patch) && c.icon !== b.icon) { setIcon(c.icon); patchTreeItem(page.id, { icon: c.icon }); }
    if (!('props' in patch) && JSON.stringify(c.props) !== JSON.stringify(b.props)) setProps(c.props);
    base.current = { content: server, title: c.title, icon: c.icon, props: c.props };
    showToast(tr('Se combinaron tus cambios con los de otra persona.'));
    return true;
  };
  useEffect(() => { const s = saver.current!; chrome.setStatus('idle'); return () => { s.dispose(); hideToast(); }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { chrome.setCrumbs(page.crumbs, title, icon); }, [page.crumbs, title, icon]); // eslint-disable-line react-hooks/exhaustive-deps

  const [opts, setOpts] = useState({ template: !!page.template, fullWidth: !!page.fullWidth });
  useLayoutEffect(() => {
    chrome.setPageMenu({ ...opts, editable, toggle: (k) => {
      const v = !opts[k]; setOpts((o) => ({ ...o, [k]: v }));
      setPageOptions(page.id, { [k]: v }).then(() => { if (k === 'template') showToast(v ? tr('Lista: aparecerá como plantilla al empezar una página vacía.') : tr('Ya no es una plantilla.')); })
        .catch((e) => { setOpts((o) => ({ ...o, [k]: !v })); showToast(e instanceof ApiError ? e.message : tr('No se pudo completar la acción.')); });
    } });
    return () => chrome.setPageMenu(null);
  }, [opts, editable, page.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // An empty page offers the templates people have marked.
  const [blank, setBlank] = useState(() => editable && !opts.template && isBlank(page.content));
  const [templates, setTemplates] = useState<Crumb[]>([]);
  const [filling, setFilling] = useState(false);
  useEffect(() => { if (blank) getTemplates().then((t) => setTemplates(t.filter((x) => x.id !== page.id)), () => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const fill = async (id: string) => {
    setFilling(true);
    try { await saver.current!.flush(); await applyTemplate(page.id, id); await refreshTree(); reload(); }
    catch (e) { setFilling(false); showToast(e instanceof ApiError ? e.message : tr('No se pudo usar la plantilla.')); }
  };

  const grow = () => { const t = titleRef.current; if (t) { t.style.height = '0'; t.style.height = `${t.scrollHeight}px`; } };
  useLayoutEffect(grow, [title]);
  useEffect(() => { if ((loc.state as { focusTitle?: boolean } | null)?.focusTitle || (editable && !page.title && !page.content.length)) titleRef.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const saveTitle = (v: string) => { setTitle(v); patchTreeItem(page.id, { title: v }); saver.current!.queue({ title: v }); };
  const saveIcon = (v: string) => { setIcon(v); patchTreeItem(page.id, { icon: v }); saver.current!.queue({ icon: v }); };
  const saveProp = (k: string, v: string) => { const n = { ...props, [k]: v }; setProps(n); saver.current!.queue({ props: n }); };
  const focusEditor = () => (editorWrap.current?.querySelector('.bn-editor[contenteditable="true"]') as HTMLElement | null)?.focus();
  const [added, setAdded] = useState<Set<string>>(new Set());
  const [justAdded, setJustAdded] = useState('');
  const [addMenu, setAddMenu] = useState(false);
  const addBtn = useRef<HTMLButtonElement>(null);
  const KNOWN = ['Estado', 'Dueño', 'Revisado'];
  const label = useLabel();
  const hasVal = (k: string) => !!props[k];
  const shownKeys = [...KNOWN.filter((k) => hasVal(k) || added.has(k)), ...Object.keys(props).filter((k) => !KNOWN.includes(k) && hasVal(k))];
  const missing = KNOWN.filter((k) => !shownKeys.includes(k));
  const orphan = page.children.filter((c) => !mentioned.has(c.id));

  return (
    <article className={`n-page${opts.fullWidth ? ' n-wide' : ''}`}>
      <div className={`n-head${icon ? ' has-icon' : ''}`}>
        {icon && <button ref={iconBtn} className="n-page-icon" disabled={!editable} aria-label={tr('Cambiar ícono')} onClick={() => setIconPick(true)}><span>{icon}</span></button>}
        {editable && !icon && <div className="n-head-hover"><button ref={iconBtn} className="n-ghost" onClick={() => setIconPick(true)}>{tr('☺ Agregar ícono')}</button></div>}
        {iconPick && <EmojiPicker anchor={iconBtn.current} canRemove={!!icon} onClose={() => setIconPick(false)} onPick={saveIcon} />}
        {editable
          ? <textarea ref={titleRef} className="n-title" rows={1} aria-label={tr('Título de la página')} placeholder={tr('Sin título')} value={title} spellCheck={false}
            onChange={(e) => saveTitle(e.target.value.replace(/\n/g, ' '))}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); focusEditor(); } }} />
          : <h1 className="n-title n-title-ro">{title || tr('Sin título')}</h1>}
      </div>

      <div className="n-props">
        {shownKeys.map((k) => (
          <PropRow key={k} name={label(k)} icon={PROP_ICON[k] ?? '≡'}>
            {k === 'Estado' ? <StateSelect value={props.Estado ?? ''} disabled={!editable} onChange={(v) => saveProp('Estado', v)} />
              : k === 'Revisado' ? <DateValue label={label('Revisado')} value={props.Revisado ?? ''} disabled={!editable} onChange={(v) => saveProp('Revisado', v)} />
              : editable ? <input className="n-prop-input" aria-label={label(k)} autoFocus={justAdded === k} value={props[k] ?? ''} onChange={(e) => saveProp(k, e.target.value)} />
              : <span className="n-prop-static">{props[k]}</span>}
          </PropRow>
        ))}
        {editable && missing.length > 0 && (
          <div className="n-prop-add">
            <button ref={addBtn} className="n-ghost" onClick={() => setAddMenu(true)}>{tr('＋ Agregar una propiedad')}</button>
            {addMenu && <Popover anchor={addBtn.current} onClose={() => setAddMenu(false)} className="n-menu">
              {missing.map((k) => <button key={k} className="n-menu-item" onClick={() => { setAdded((s) => new Set(s).add(k)); setJustAdded(k); setAddMenu(false); if (k === 'Estado') setTimeout(() => (document.querySelector('.n-prop-select') as HTMLElement | null)?.click(), 0); if (k === 'Revisado') setTimeout(() => (document.querySelector('.n-props .n-date-btn') as HTMLElement | null)?.click(), 0); }}><span className="n-prop-i">{PROP_ICON[k]}</span>{label(k)}</button>)}
            </Popover>}
          </div>
        )}
      </div>

      <div ref={editorWrap} className="n-editor-wrap" data-testid="editor">
        <RichEditor initial={initial} onEditor={(e) => { editorRef.current = e; }} editable={editable} pageId={page.id} onChange={(ed) => {
          contentRef.current = null; setBlank(editable && !opts.template && isBlank(ed.document as never));
          saver.current!.queue({ content: () => { const d = ed.document as unknown as Block[]; setMentioned(mentionedIds(d)); return d; } });
        }} />
      </div>

      {blank && templates.length > 0 && (
        <section className="n-start" aria-label={tr('Empezar con una plantilla')} data-testid="templates">
          <div className="n-children-h">{tr('Empezar con una plantilla')}</div>
          {templates.map((t) => <button key={t.id} type="button" className="n-start-i" disabled={filling} onClick={() => void fill(t.id)}><PageIcon icon={t.icon} /><span>{t.title || tr('Sin título')}</span></button>)}
        </section>
      )}

      {orphan.length > 0 && (
        <section className="n-children" aria-label={tr('Páginas en esta sección')}>
          <div className="n-children-h">{tr('Páginas en esta sección')}</div>
          <div className="n-children-list">{orphan.map((c) => <Link key={c.id} className="n-childlink" to={`/p/${c.id}`}><PageIcon icon={c.icon} /><span>{c.title || tr('Sin título')}</span></Link>)}</div>
        </section>
      )}
    </article>
  );
}

function PropRow({ name, icon, children }: { name: string; icon: string; children: React.ReactNode }) {
  return <div className="n-prop"><div className="n-prop-k"><span className="n-prop-i">{icon}</span><span>{name}</span></div><div className="n-prop-v">{children}</div></div>;
}

function StateSelect({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const label = useLabel();
  const cur = STATES.find((s) => s.v === value);
  return (
    <>
      <button ref={ref} className="n-prop-select" disabled={disabled} aria-label={label('Estado')} onClick={() => setOpen(true)}>
        {value ? <span className={`n-pill n-bg-${cur?.c ?? 'gray'}`}><i className="n-dot" />{label(value)}</span> : <span className="n-faint">{tr('Vacío')}</span>}
      </button>
      {open && <Popover anchor={ref.current} onClose={() => setOpen(false)} className="n-menu">
        {STATES.map((s) => <button key={s.v} className="n-menu-item" onClick={() => { onChange(s.v); setOpen(false); }}><span className={`n-pill n-bg-${s.c}`}><i className="n-dot" />{label(s.v)}</span></button>)}
        {value && <button className="n-menu-item n-faint" onClick={() => { onChange(''); setOpen(false); }}>{tr('Quitar')}</button>}
      </Popover>}
    </>
  );
}
