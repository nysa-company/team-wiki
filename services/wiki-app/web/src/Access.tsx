import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { LABEL_KEYS } from '../../shared/contract.ts';
import type { Access, Feedback, Group, Level, Member, PageAccess } from '../../shared/contract.ts';
import { ApiError, createGroup, deleteGroup, deleteMember, getAccess, getDefaultAccess, getFeedback, getGroups, getMembers, patchGroup, putAccess, putDefaultAccess, putMember, putSettings, resolveFeedback } from './api';
import { fmtDateTime, localPart, refreshTree, showToast, useCloseOnEscape, refreshMe, useMe } from './store';
import { Popover, TrashIcon } from './ui';
import { tr, trAny } from '../../shared/i18n.ts';

const msg = (e: unknown) => (e instanceof ApiError ? e.message : tr('No se pudo completar la acción.'));
const LEVELS: [Level, string][] = [['full', tr('Acceso completo')], ['edit', tr('Puede editar')], ['view', tr('Puede ver')], ['none', tr('Sin acceso')]];
const everyoneName = (org: string) => (org ? tr('Todos en {0}', org) : tr('Todos'));
const everyoneDesc = (org: string): Record<Level, string> => {
  const who = org ? tr('Cualquier persona de {0}', org) : tr('Cualquier persona');
  return {
    full: tr('{0} puede editar y compartir', who),
    edit: tr('{0} puede editar', who),
    view: tr('{0} puede ver', who),
    none: tr('Solo las personas y grupos de arriba'),
  };
};
const people = (n: number) => `${n} ${n === 1 ? tr('persona') : tr('personas')}`;

/** Round avatar with the first letter (people) or an icon (groups, workspace), colour picked from the text. */
function Avatar({ text, icon }: { text: string; icon?: ReactNode }) {
  const hue = [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return <span className="n-av" style={icon ? undefined : { background: `hsl(${hue} 45% 88%)`, color: `hsl(${hue} 40% 32%)` }} aria-hidden>{icon ?? text.charAt(0).toUpperCase()}</span>;
}
const GroupIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="5.5" cy="5" r="2.4" /><circle cx="11" cy="5.6" r="2" /><path d="M1 13c0-2.4 2-4 4.5-4S10 10.6 10 13zM10.6 13c0-1.6-.5-2.8-1.4-3.6.5-.3 1.1-.4 1.8-.4 2 0 3.6 1.3 3.6 4z" /></svg>;
const OrgIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2 14V3.5L8 1.5v12.5zm7 0V6l5 1.6V14zM3.8 5h1.6v1.4H3.8zm0 2.8h1.6v1.4H3.8zm0 2.8h1.6V12H3.8z" /></svg>;

/** A person/group/everyone row: avatar, name + secondary line, level picker on the right. */
function Row({ avatar, name, sub, children, ...rest }: { avatar: ReactNode; name: ReactNode; sub?: ReactNode; children?: ReactNode; [k: `data-${string}`]: string }) {
  return <div className="n-prow" {...rest}>{avatar}<span className="n-prow-t"><span className="n-prow-name">{name}</span>{sub && <span className="n-prow-sub">{sub}</span>}</span>{children}</div>;
}
function LevelPick({ label, value, onChange, readOnly, allowNone, allowRemove }: { label: string; value: Level; onChange: (v: Level | 'remove') => void; readOnly: boolean; allowNone?: boolean; allowRemove?: boolean }) {
  if (readOnly) return <span className="n-lvl-ro">{LEVELS.find(([v]) => v === value)?.[1]}</span>;
  return <select className="n-lvl" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as Level | 'remove')}>
    {LEVELS.filter(([v]) => allowNone || v !== 'none').map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    {allowRemove && <option value="remove">{tr('Quitar')}</option>}
  </select>;
}

/** Notion's share list: invite box, people and groups with access, then "Acceso general". onChange gets the new Access. */
function AccessEditor({ access, groups, readOnly, onChange }: { access: Access; groups: Group[]; readOnly: boolean; onChange: (a: Access) => void }) {
  const { orgName } = useMe();
  const [q, setQ] = useState('');
  const [pick, setPick] = useState<Group | null>(null);
  const [lvl, setLvl] = useState<Level>('view');
  const [focus, setFocus] = useState(false);
  const typed = q.trim().toLowerCase();
  const already = (type: string, id: string) => access.grants.some((g) => g.type === type && g.id === id);
  const sugg = !pick && focus ? groups.filter((g) => !already('group', g.id) && (!typed || g.name.toLowerCase().includes(typed))).slice(0, 6) : [];
  const add = () => {
    const g = pick ? { type: 'group' as const, id: pick.id } : typed.includes('@') ? { type: 'user' as const, id: typed } : null;
    if (!g) return;
    onChange({ ...access, grants: [...access.grants.filter((x) => !(x.type === g.type && x.id === g.id)), { ...g, level: lvl }] });
    setQ(''); setPick(null);
  };
  const setGrant = (i: number, v: Level | 'remove') => onChange({ ...access, grants: v === 'remove' ? access.grants.filter((_, j) => j !== i) : access.grants.map((g, j) => (j === i ? { ...g, level: v } : g)) });
  return <>
    {!readOnly && <form className="n-invite" onSubmit={(e) => { e.preventDefault(); add(); }}>
      <div className="n-invite-box">
        {pick && <span className="n-chip">{pick.name}<button type="button" className="n-iconbtn" aria-label={tr('Quitar grupo elegido')} onClick={() => setPick(null)}>×</button></span>}
        {!pick && <input aria-label={tr('Correo para dar acceso')} placeholder={tr('Correo o grupo…')} value={q} autoComplete="off"
          onChange={(e) => setQ(e.target.value)} onFocus={() => setFocus(true)} onBlur={() => setTimeout(() => setFocus(false), 150)} />}
        <select className="n-lvl" aria-label={tr('Nivel de la persona nueva')} value={lvl} onChange={(e) => setLvl(e.target.value as Level)}>{LEVELS.filter(([v]) => v !== 'none').map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      </div>
      <button className="n-btn-primary" type="submit" disabled={!pick && !typed.includes('@')}>{tr('Invitar')}</button>
      {sugg.length > 0 && <div className="n-invite-sugg" role="listbox" aria-label={tr('Grupos')}>
        <div className="n-menu-h">{tr('Grupos')}</div>
        {sugg.map((g) => <button type="button" role="option" aria-selected={false} key={g.id} className="n-menu-item n-prow-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => { setPick(g); setQ(''); }}>
          <Row avatar={<Avatar text={g.name} icon={<GroupIcon />} />} name={g.name} sub={people(g.members.length + g.fixed.length)} />
        </button>)}
      </div>}
    </form>}
    <div className="n-plist">
      {access.grants.map((g, i) => {
        const gr = g.type === 'group' ? groups.find((x) => x.id === g.id) : null;
        const label = g.type === 'group' ? (gr?.name ?? tr('Grupo')) : g.id;
        return <Row key={`${g.type}:${g.id}`} data-who={g.id}
          avatar={g.type === 'group' ? <Avatar text={label} icon={<GroupIcon />} /> : <Avatar text={g.id} />}
          name={g.type === 'group' ? label : localPart(g.id)} sub={g.type === 'group' ? (gr ? people(gr.members.length + gr.fixed.length) : '') : g.id}>
          <LevelPick label={tr('Acceso de {0}', label)} value={g.level} readOnly={readOnly} allowRemove onChange={(v) => setGrant(i, v)} />
        </Row>;
      })}
    </div>
    <div className="n-menu-h n-sec-h">{tr('Acceso general')}</div>
    <Row avatar={<Avatar text="" icon={<OrgIcon />} />} name={everyoneName(orgName)} sub={everyoneDesc(orgName)[access.everyone]}>
      <LevelPick label={tr('Acceso de {0}', everyoneName(orgName))} value={access.everyone} readOnly={readOnly} allowNone onChange={(v) => v !== 'remove' && onChange({ ...access, everyone: v })} />
    </Row>
  </>;
}

/** "Compartir" (everyone who can see the page): who has access; changing it makes the page's own access. */
export function SharePopover({ pageId, hasParent, anchor, onClose, onChanged }: { pageId: string; hasParent: boolean; anchor: HTMLElement | null; onClose: () => void; onChanged: () => void }) {
  const [acc, setAcc] = useState<PageAccess | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [err, setErr] = useState('');
  const [showLog, setShowLog] = useState(false);
  useEffect(() => { getAccess(pageId).then(setAcc).catch((e) => setErr(msg(e))); getGroups().then(setGroups).catch(() => {}); }, [pageId]);
  const save = async (a: Access | null) => {
    setErr('');
    try { setAcc(await putAccess(pageId, a)); await refreshTree(); onChanged(); } catch (e) { setErr(msg(e)); }
  };
  const copy = () => { void navigator.clipboard?.writeText(`${location.origin}/p/${pageId}`).then(() => showToast(tr('Enlace copiado'))); };
  return (
    <Popover anchor={anchor} onClose={onClose} className="n-share" align="right" width={440}>
      <div data-testid="share">
        <div className="n-share-head"><span className="n-share-tab">{tr('Compartir')}</span></div>
        <div className="n-share-body">
          {!acc && !err && <div className="n-empty">{tr('Cargando…')}</div>}
          {acc && <AccessEditor access={acc.effective} groups={groups} readOnly={!acc.canShare} onChange={(a) => void save(a)} />}
          {err && <div className="n-settings-err" role="alert">{err}</div>}
        </div>
        {acc && <div className="n-share-foot">
          <span className="n-share-note">
            {!acc.canShare ? tr('Solo quien tiene acceso completo puede cambiar esto.')
              : acc.own === null ? (acc.inheritedFrom ? <>{tr('Heredado de')} <Link to={`/p/${acc.inheritedFrom.id}`} onClick={onClose}>{acc.inheritedFrom.title || tr('Sin título')}</Link></> : tr('Acceso predeterminado del espacio'))
              : hasParent ? <>{tr('Acceso propio de esta página ·')} <button className="n-link" onClick={() => void save(null)}>{tr('Volver a heredar')}</button></> : tr('Acceso propio de esta página')}
          </span>
          <button className="n-share-copy" onClick={copy}>{tr('Copiar enlace')}</button>
        </div>}
        {acc && acc.log.length > 0 && <div className="n-share-log">
          <button className="n-link n-faint" aria-expanded={showLog} onClick={() => setShowLog((v) => !v)}>{tr('Cambios recientes')} {showLog ? '▾' : '▸'}</button>
          {showLog && <ul>{acc.log.slice(0, 5).map((c, i) => <li key={i}>{localPart(c.by)} · {fmtDateTime(c.at)}</li>)}</ul>}
        </div>}
      </div>
    </Popover>
  );
}

// ───────────── Settings (admins): Miembros · Grupos · Acceso predeterminado ─────────────
type Tab = 'members' | 'groups' | 'default' | 'names' | 'comments';
const TABS: [Tab, string][] = [['members', tr('Miembros')], ['groups', tr('Grupos')], ['default', tr('Acceso predeterminado')], ['names', tr('Nombres')], ['comments', tr('Comentarios')]];

export function MembersModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('members');
  useCloseOnEscape(true, onClose);
  return (
    <div className="n-modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="n-settings" role="dialog" aria-label={tr('Configuración y miembros')} data-testid="settings">
        <nav className="n-set-nav" aria-label={tr('Secciones')}>
          <div className="n-set-nav-h">{tr('Configuración')}</div>
          {TABS.map(([k, l]) => <button key={k} className={`n-set-nav-i${tab === k ? ' on' : ''}`} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k)}>{l}</button>)}
        </nav>
        <div className="n-set-main">
          <button className="n-iconbtn n-set-close" aria-label={tr('Cerrar configuración')} onClick={onClose}>×</button>
          {tab === 'members' && <MembersTab />}
          {tab === 'groups' && <GroupsTab />}
          {tab === 'default' && <DefaultTab />}
          {tab === 'names' && <NamesTab />}
          {tab === 'comments' && <section data-testid="comments"><Head title={tr('Comentarios')} note={tr('Lo que la gente reporta desde su asistente (Claude, ChatGPT…) y las búsquedas que no encontraron nada.')} /><FeedbackList /></section>}
        </div>
      </div>
    </div>
  );
}

function Head({ title, note, children }: { title: string; note: string; children?: ReactNode }) {
  return <div className="n-set-head"><div><h2>{title}</h2><p className="n-settings-note">{note}</p></div>{children}</div>;
}

function MembersTab() {
  const me = useMe();
  const [list, setList] = useState<Member[] | null>(null);
  const [editors, setEditors] = useState('Editores');
  useEffect(() => { getGroups().then((g) => setEditors((d) => g.find((x) => x.id === 'editores')?.name ?? d)).catch(() => {}); }, []);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'admin'>('editor');
  const [err, setErr] = useState('');
  const load = () => getMembers().then(setList).catch((e) => setErr(msg(e)));
  useEffect(() => { void load(); }, []);
  const run = async (f: () => Promise<unknown>) => { setErr(''); try { await f(); await load(); } catch (e) { setErr(msg(e)); } };
  const ROLE = { editor: tr('Editor'), admin: tr('Administrador') };
  return <section>
    <Head title={tr('Miembros')} note={tr('Cualquier persona con cuenta @{0} puede leer. Los editores (grupo {1}) editan según el acceso de cada página; los administradores además gestionan miembros, grupos y accesos.', me.domain, editors)} />
    <form className="n-invite" onSubmit={(e) => { e.preventDefault(); const v = email.trim().toLowerCase(); if (v) void run(async () => { await putMember(v, role); setEmail(''); }); }}>
      <div className="n-invite-box">
        <input type="email" aria-label={tr('Correo de la persona')} placeholder={tr('nombre@{0}', me.domain)} value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="n-lvl" aria-label={tr('Rol de la persona nueva')} value={role} onChange={(e) => setRole(e.target.value as 'editor' | 'admin')}><option value="editor">{tr('Editor')}</option><option value="admin">{tr('Administrador')}</option></select>
      </div>
      <button className="n-btn-primary" type="submit" disabled={!email.includes('@')}>{tr('Agregar persona')}</button>
    </form>
    {err && <div className="n-settings-err" role="alert">{err}</div>}
    <div className="n-set-th"><span>{tr('Persona')}</span><span>{tr('Rol')}</span></div>
    <div className="n-plist" data-testid="members">
      {list === null && <div className="n-empty">{tr('Cargando…')}</div>}
      {list?.length === 0 && <div className="n-empty">{tr('Aún no hay editores ni administradores.')}</div>}
      {list?.map((m) => (
        <Row key={m.email} data-email={m.email} avatar={<Avatar text={m.email} />} name={<>{localPart(m.email)}{m.email === me.email && <span className="n-faint"> {tr('(tú)')}</span>}</>} sub={m.email}>
          {m.fixed ? <span className="n-lvl-ro">{tr('Administrador (fijo)')}</span> : <>
            <select className="n-lvl" aria-label={tr('Rol de {0}', m.email)} value={m.role} onChange={(e) => void run(() => putMember(m.email, e.target.value as 'editor' | 'admin'))}>{Object.entries(ROLE).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            <button className="n-iconbtn n-row-x" aria-label={tr('Quitar a {0}', m.email)} title={tr('Quitar (vuelve a ser lector)')} onClick={() => void run(() => deleteMember(m.email))}>×</button>
          </>}
        </Row>
      ))}
    </div>
  </section>;
}

function GroupsTab() {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const load = () => getGroups().then(setGroups).catch((e) => setErr(msg(e)));
  useEffect(() => { void load(); }, []);
  const run = async (f: () => Promise<unknown>) => { setErr(''); try { await f(); await load(); } catch (e) { setErr(msg(e)); } };
  return <section data-testid="groups">
    <Head title={tr('Grupos')} note={tr('Comparte páginas con un grupo en vez de persona por persona. Quien entra a un grupo recibe el acceso de todas sus páginas.')}>
      {!creating && <button className="n-btn-primary" onClick={() => setCreating(true)}>{tr('Crear grupo')}</button>}
    </Head>
    {creating && <form className="n-invite" onSubmit={(e) => { e.preventDefault(); const v = name.trim(); if (v) void run(async () => { const g = await createGroup(v); setName(''); setCreating(false); setOpen(g.id); }); }}>
      <div className="n-invite-box"><input autoFocus aria-label={tr('Nombre del grupo nuevo')} placeholder={tr('Nombre del grupo, p. ej. Producto')} value={name} onChange={(e) => setName(e.target.value)} /></div>
      <button className="n-btn-primary" type="submit" disabled={!name.trim()}>{tr('Crear')}</button>
      <button type="button" className="n-btn-plain" onClick={() => { setCreating(false); setName(''); }}>{tr('Cancelar')}</button>
    </form>}
    {err && <div className="n-settings-err" role="alert">{err}</div>}
    <div className="n-plist">
      {groups === null && <div className="n-empty">{tr('Cargando…')}</div>}
      {groups?.map((g) => <GroupRow key={g.id} g={g} open={open === g.id} toggle={() => setOpen(open === g.id ? null : g.id)} run={run} />)}
    </div>
  </section>;
}

function GroupRow({ g, open, toggle, run }: { g: Group; open: boolean; toggle: () => void; run: (f: () => Promise<unknown>) => Promise<void> }) {
  const { domain } = useMe();
  const [name, setName] = useState(g.name);
  const [email, setEmail] = useState('');
  useEffect(() => setName(g.name), [g.name]);
  const n = g.members.length + g.fixed.length;
  const del = () => { if (confirm(tr('¿Eliminar el grupo «{0}»? Quien tenía acceso solo por este grupo lo pierde.', g.name))) void run(() => deleteGroup(g.id)); };
  return <div className={`n-grp${open ? ' open' : ''}`} data-group={g.id}>
    <div className="n-grp-head">
      <button className="n-prow n-prow-btn" aria-expanded={open} aria-label={`${g.name}, ${people(n)}`} onClick={toggle}>
        <Avatar text={g.name} icon={<GroupIcon />} />
        <span className="n-prow-t"><span className="n-prow-name">{g.name}</span><span className="n-prow-sub">{people(n)}</span></span>
        <span className="n-faint">{open ? '▾' : '▸'}</span>
      </button>
      {g.id === 'editores' ? <span className="n-grp-del-ph" /> : <button className="n-iconbtn n-grp-del" aria-label={tr('Eliminar el grupo {0}', g.name)} title={tr('Eliminar grupo')} onClick={del}><TrashIcon /></button>}
    </div>
    {open && <div className="n-grp-body">
      <label className="n-grp-name">{tr('Nombre')}
        <input className="n-input" aria-label={tr('Nombre del grupo {0}', g.name)} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => { const v = name.trim(); if (v && v !== g.name) void run(() => patchGroup(g.id, { name: v })); else setName(g.name); }} />
      </label>
      <form className="n-invite" onSubmit={(e) => { e.preventDefault(); const v = email.trim().toLowerCase(); if (v.includes('@') && !g.members.includes(v)) { void run(() => patchGroup(g.id, { members: [...g.members, v] })); setEmail(''); } }}>
        <div className="n-invite-box"><input type="email" aria-label={tr('Correo para agregar a {0}', g.name)} placeholder={tr('Agregar persona: nombre@{0}', domain)} value={email} onChange={(e) => setEmail(e.target.value)} /></div>
        <button className="n-btn-primary" type="submit" disabled={!email.includes('@')}>{tr('Agregar')}</button>
      </form>
      {n === 0 && <div className="n-empty">{tr('Aún no hay nadie en este grupo.')}</div>}
      {g.fixed.map((m) => <Row key={m} avatar={<Avatar text={m} />} name={localPart(m)} sub={m}><span className="n-lvl-ro">{tr('Fijo (configuración)')}</span></Row>)}
      {g.members.map((m) => <Row key={m} avatar={<Avatar text={m} />} name={localPart(m)} sub={m}>
        <button className="n-iconbtn n-row-x" aria-label={tr('Quitar a {0} de {1}', m, g.name)} onClick={() => void run(() => patchGroup(g.id, { members: g.members.filter((x) => x !== m) }))}>×</button>
      </Row>)}
      {g.id !== 'editores' && <button className="n-btn-danger" onClick={del}>{tr('Eliminar grupo')}</button>}
    </div>}
  </div>;
}

function DefaultTab() {
  const [acc, setAcc] = useState<Access | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [err, setErr] = useState('');
  useEffect(() => { getDefaultAccess().then(setAcc).catch((e) => setErr(msg(e))); getGroups().then(setGroups).catch(() => {}); }, []);
  return <section data-testid="default-access">
    <Head title={tr('Acceso predeterminado')} note={tr('Aplica a las páginas que no tienen su propio acceso ni lo heredan de una página de arriba.')} />
    {acc && <AccessEditor access={acc} groups={groups} readOnly={false} onChange={(a) => { setErr(''); putDefaultAccess(a).then(setAcc).catch((e) => setErr(msg(e))); }} />}
    {err && <div className="n-settings-err" role="alert">{err}</div>}
  </section>;
}

/** Own names for the page properties and states. Empty = the built-in name. */
function NamesTab() {
  const { settings } = useMe();
  const [err, setErr] = useState('');
  const save = (k: string, v: string) => {
    if (v.trim() === (settings.labels[k] ?? '')) return;
    setErr(''); putSettings({ labels: { [k]: v.trim() } }).then(refreshMe).catch((e) => setErr(msg(e)));
  };
  const list = (title: string, keys: readonly string[]) => <>
    <div className="n-set-th"><span>{title}</span></div>
    {keys.map((k) => <label key={k} className="n-name-row"><span>{trAny(k)}</span>
      <input className="n-input" maxLength={60} aria-label={tr('Nombre para «{0}»', trAny(k))} placeholder={trAny(k)} defaultValue={settings.labels[k] ?? ''} onBlur={(e) => save(k, e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
    </label>)}
  </>;
  return <section data-testid="names">
    <Head title={tr('Nombres')} note={tr('Cambia cómo se llaman las propiedades y los estados de las páginas. Si lo dejas vacío, vuelve al nombre original.')} />
    {err && <div className="n-settings-err" role="alert">{err}</div>}
    {list(tr('Propiedades'), LABEL_KEYS.props)}
    {list(tr('Estados'), LABEL_KEYS.states)}
  </section>;
}

/** Without a page: everything, for admins. */
function FeedbackList({ pageId }: { pageId?: string }) {
  const [list, setList] = useState<Feedback[] | null>(null);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState('');
  const load = () => getFeedback(pageId).then(setList).catch((e) => setErr(msg(e)));
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = list?.filter((f) => !!f.resolved === done);
  const closed = list?.filter((f) => f.resolved).length ?? 0;
  const KIND = { page: tr('Página'), connector: tr('Conector'), search: tr('Búsqueda sin resultados') };
  return <>
    {err && <div className="n-settings-err" role="alert">{err}</div>}
    {closed > 0 && <button className="n-link-btn" onClick={() => setDone((d) => !d)}>{done ? tr('Ver pendientes') : tr('Ver resueltos ({0})', closed)}</button>}
    {!list && !err && <div className="n-empty">{tr('Cargando…')}</div>}
    {shown?.length === 0 && <div className="n-empty">{tr('No hay comentarios.')}</div>}
    {shown?.map((f) => <div key={f.id} className="n-fb" data-feedback={f.id}>
      <div className="n-fb-b">
        <div className="n-fb-t">{f.kind === 'search' ? tr('«{0}»', f.text) : f.text}</div>
        <div className="n-prow-sub">{[KIND[f.kind], f.tool, f.by && localPart(f.by), f.times > 1 && tr('{0} veces', f.times), fmtDateTime(f.at)].filter(Boolean).join(' · ')}</div>
        {f.page && !pageId && <a className="n-fb-p" href={`/p/${f.page.id}`}>↗ {f.page.title || tr('Sin título')}</a>}
      </div>
      <button className="n-btn-plain" onClick={() => void resolveFeedback(f.id, !f.resolved).then(load).catch((e) => setErr(msg(e)))}>{f.resolved ? tr('Reabrir') : tr('Resolver')}</button>
    </div>)}
  </>;
}

export function PageComments({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  useCloseOnEscape(true, onClose);
  return <div className="n-modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="n-page-fb" role="dialog" aria-label={tr('Comentarios del conector')} data-testid="page-comments">
      <button className="n-iconbtn n-set-close" aria-label={tr('Cerrar')} onClick={onClose}>×</button>
      <Head title={tr('Comentarios')} note={tr('Lo que la gente reportó sobre esta página desde su asistente.')} />
      <FeedbackList pageId={pageId} />
    </div>
  </div>;
}
