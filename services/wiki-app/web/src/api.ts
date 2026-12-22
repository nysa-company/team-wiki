import type { Access, Block, Crumb, Feedback, Group, Database, DatabaseSummary, Member, Page, PageAccess, Row, Settings, SyncedBlock, TrashItem, TreeItem, VersionDetail, VersionInfo } from '../../shared/contract.ts';

export class ApiError extends Error {
  status: number;
  body: { error?: string; message?: string; current?: unknown } | null;
  constructor(status: number, body: ApiError['body']) {
    super(body?.message ?? `Error ${status}`);
    this.status = status;
    this.body = body;
  }
  get conflict() { return this.status === 409; }
}

// Browsers refuse keepalive requests over 64 KB; those go out as plain fetches and may not survive the page unloading.
let keepaliveDropped = false;
export const takeKeepaliveDropped = () => { const d = keepaliveDropped; keepaliveDropped = false; return d; };

export async function api<T>(method: string, url: string, body?: unknown, opts: { keepalive?: boolean; noLoginRedirect?: boolean } = {}): Promise<T> {
  const json = body !== undefined ? JSON.stringify(body) : undefined;
  const keepalive = opts.keepalive && (json?.length ?? 0) < 60_000;
  if (opts.keepalive && !keepalive) keepaliveDropped = true;
  const r = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: json,
    keepalive,
  });
  if (r.status === 401 && !opts.noLoginRedirect) {
    window.location.href = `/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    return new Promise<T>(() => {});
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, data);
  return data as T;
}

export const getMe = () => api<{ email: string; role?: 'reader' | 'editor' | 'admin'; canEdit: boolean; isAdmin?: boolean; homePageId: string | null; orgName: string; domain: string; settings: Settings }>('GET', '/api/me');
export const putSettings = (b: Partial<Settings>) => api<Settings>('PUT', '/api/settings', b);
export const getTree = () => api<TreeItem[]>('GET', '/api/tree');
export const getPage = (id: string) => api<Page>('GET', `/api/pages/${id}`);
export const createPage = (b: { parentId: string | null; title?: string; icon?: string }) => api<Page>('POST', '/api/pages', b);
export const deletePage = (id: string) => api<{ ok: true }>('DELETE', `/api/pages/${id}`);
/** done: the person finished typing; a search without results is then counted for the admins */
export const searchPages = (q: string, done = false) => api<{ id: string; title: string; icon: string; path: string; snippet: string; rowId?: string }[]>('GET', `/api/search?q=${encodeURIComponent(q)}${done ? '&done=1' : ''}`);
export const listDatabases = () => api<DatabaseSummary[]>('GET', '/api/databases');
export const getDatabase = (id: string) => api<Database>('GET', `/api/databases/${id}`);
export const createDatabase = (pageId: string) => api<Database>('POST', '/api/databases', { pageId });
export const duplicateDatabase = (id: string, pageId: string) => api<Database>('POST', `/api/databases/${id}/duplicate`, { pageId });
// Database writes never redirect to the login (that drops the edit): callers keep the change and retry on 401, like page saves.
const W = { noLoginRedirect: true };
export const patchDatabase = (id: string, b: object, keepalive?: boolean) => api<Database>('PATCH', `/api/databases/${id}`, b, { keepalive, ...W });
export const createRow = (dbId: string, b: { cells?: Row['cells']; afterId?: string | null; templateId?: string; template?: boolean }) => api<Row>('POST', `/api/databases/${dbId}/rows`, b, W);
export const patchRow = (id: string, b: object, keepalive?: boolean) => api<Row>('PATCH', `/api/rows/${id}`, b, { keepalive, ...W });
export const moveRow = (id: string, afterId: string | null) => api<{ ok: true }>('POST', `/api/rows/${id}/move`, { afterId }, W);
export const deleteRow = (id: string) => api<{ ok: true }>('DELETE', `/api/rows/${id}`, undefined, W);

export async function uploadFile(file: File, pageId: string): Promise<string> {
  const r = await fetch(`/api/files?pageId=${encodeURIComponent(pageId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file });
  if (r.status === 401) { window.location.href = `/auth/login?next=${encodeURIComponent(location.pathname)}`; return new Promise(() => {}); }
  if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => null));
  return (await r.json()).url as string;
}
export const resolveFileUrl = async (url: string) => (url.startsWith('file:') ? `/api/files/${url.slice(5)}` : url);
// Page saves never redirect to the login: that would throw away what was just typed (the Saver keeps retrying and tells the user).
export const patchPage = (id: string, b: object, keepalive?: boolean) => api<Page>('PATCH', `/api/pages/${id}`, b, { keepalive, noLoginRedirect: true });
export const getVersions = (id: string) => api<VersionInfo[]>('GET', `/api/pages/${id}/versions`);
export const getVersion = (id: string, n: number) => api<VersionDetail>('GET', `/api/pages/${id}/versions/${n}`);
export const restoreVersion = (id: string, version: number, n: number) => api<Page>('POST', `/api/pages/${id}/restore-version`, { version, n });
export const getTrash = () => api<TrashItem[]>('GET', '/api/trash');
export const restorePageFromTrash = (id: string) => api<{ ok: true }>('POST', `/api/pages/${id}/restore`);
export const getMembers = () => api<Member[]>('GET', '/api/members');
export const putMember = (email: string, role: 'editor' | 'admin') => api<Member>('PUT', `/api/members/${encodeURIComponent(email)}`, { role });
export const deleteMember = (email: string) => api<{ ok: true }>('DELETE', `/api/members/${encodeURIComponent(email)}`);
export const getAccess = (id: string) => api<PageAccess>('GET', `/api/pages/${id}/access`);
export const putAccess = (id: string, access: Access | null) => api<PageAccess>('PUT', `/api/pages/${id}/access`, { access });
export const getGroups = () => api<Group[]>('GET', '/api/groups');
export const createGroup = (name: string) => api<Group>('POST', '/api/groups', { name });
export const patchGroup = (id: string, b: { name?: string; members?: string[] }) => api<Group>('PATCH', `/api/groups/${encodeURIComponent(id)}`, b);
export const deleteGroup = (id: string) => api<{ ok: true }>('DELETE', `/api/groups/${encodeURIComponent(id)}`);
export const getDefaultAccess = () => api<Access>('GET', '/api/access/default');
export const putDefaultAccess = (a: Access) => api<Access>('PUT', '/api/access/default', a);
export const movePage = (id: string, parentId: string | null, afterId: string | null) => api<{ ok: true }>('POST', `/api/pages/${id}/move`, { parentId, afterId });

export const createRows = (dbId: string, rows: Row['cells'][]) => api<{ ids: string[] }>('POST', `/api/databases/${dbId}/rows/bulk`, { rows }, W);
export const deleteRows = (dbId: string, ids: string[]) => api<{ ok: true }>('POST', `/api/databases/${dbId}/rows/delete`, { ids }, W);
export const getTemplates = () => api<Crumb[]>('GET', '/api/templates');
export const applyTemplate = (id: string, templateId: string) => api<Page>('POST', `/api/pages/${id}/apply-template`, { templateId });
export const duplicatePage = (id: string) => api<Page>('POST', `/api/pages/${id}/duplicate`);
export const setPageOptions = (id: string, b: { template?: boolean; fullWidth?: boolean }) => api<Page>('PUT', `/api/pages/${id}/options`, b);
export const getSynced = (id: string) => api<SyncedBlock>('GET', `/api/synced/${encodeURIComponent(id)}`);
export const createSynced = (pageId: string, content: Block[]) => api<SyncedBlock>('POST', '/api/synced', { pageId, content });
export const patchSynced = (id: string, b: object, keepalive?: boolean) => api<SyncedBlock>('PATCH', `/api/synced/${encodeURIComponent(id)}`, b, { keepalive, ...W });
export const getFeedback = (pageId?: string) => api<Feedback[]>('GET', `/api/feedback${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ''}`);
export const resolveFeedback = (id: number, resolved: boolean) => api<{ ok: true }>('PATCH', `/api/feedback/${id}`, { resolved });
