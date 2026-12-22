// Contract shared by the wiki-app server (server/) and the web app (web/).
// Fixed before any code was written so the three parts fit. Change it only with the reviewer's OK.
// Types only: no runtime code here (imported with `import type` from both sides).

// ───────────────────────────── Blocks (BlockNote JSON) ─────────────────────────────
// Stored as-is in pages.content / db_rows.content (jsonb). Shape = BlockNote 0.58 `Block` JSON
// (what `editor.document` returns), restricted to the types below. ids are optional on write;
// the editor assigns them.

export type StyleSet = { bold?: true; italic?: true; underline?: true; strike?: true; code?: true; textColor?: string; backgroundColor?: string };
export type StyledText = { type: 'text'; text: string; styles: StyleSet };
export type Link = { type: 'link'; href: string; content: StyledText[] };
/** Notion-style page mention. Rendered with the page's live icon + title. */
export type PageMention = { type: 'pageMention'; props: { pageId: string } };
export type Inline = StyledText | Link | PageMention;

/** Colors use BlockNote names: default gray brown red orange yellow green blue purple pink. */
export type Color = 'default' | 'gray' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'pink';

type B<T extends string, P, C> = { id?: string; type: T; props: P; content: C; children: Block[] };
type TextProps = { textColor?: Color; backgroundColor?: Color; textAlignment?: 'left' | 'center' | 'right' | 'justify' };

export type TableCell = { type: 'tableCell'; content: Inline[]; props?: { colspan?: number; rowspan?: number; backgroundColor?: Color; textColor?: Color; textAlignment?: string } };
export type TableContent = { type: 'tableContent'; headerRows?: number; columnWidths?: (number | undefined)[]; rows: { cells: TableCell[] }[] };

export type Block =
  | B<'paragraph', TextProps, Inline[]>
  | B<'heading', TextProps & { level: 1 | 2 | 3; isToggleable?: boolean }, Inline[]>
  | B<'bulletListItem', TextProps, Inline[]>
  | B<'numberedListItem', TextProps & { start?: number }, Inline[]>
  | B<'checkListItem', TextProps & { checked: boolean }, Inline[]>
  | B<'toggleListItem', TextProps, Inline[]>
  | B<'quote', TextProps, Inline[]>
  | B<'codeBlock', { language: string }, StyledText[]>
  | B<'divider', Record<string, never>, undefined>
  | B<'table', TextProps, TableContent>
  /** url is `file:<fileId>` for wiki files (resolved by the web app to /api/files/<fileId>) or an https URL. */
  | B<'image', { url: string; caption: string; name?: string; previewWidth?: number; textAlignment?: string; showPreview?: boolean }, undefined>
  | B<'file', { url: string; name: string; caption: string }, undefined>
  /** Notion callout: emoji + background color. */
  | B<'callout', { emoji: string; color: Color }, Inline[]>
  /** Inline database (table/board) living in the page. */
  | B<'database', { databaseId: string }, undefined>
  /** Another page's database shown here with its own views. `views` = DbView[] as a JSON string (block props are plain values);
   *  '' until a database is chosen. The data follows the access of the database's page; the views follow this page's. */
  | B<'linkedDatabase', { databaseId: string; views: string }, undefined>
  /** Table of contents: lists the page's headings, nothing stored. */
  | B<'toc', Record<string, never>, undefined>
  /** https URL of another service; shown in a frame only for the hosts in shared/embed.ts, as a link otherwise. */
  | B<'embed', { url: string }, undefined>
  /** The same content on several pages (see SyncedBlock). */
  | B<'synced', { syncId: string }, undefined>
  /** Side-by-side layout: `columnList` holds 2+ `column` blocks as children; each column's children are ordinary blocks (no nested columnList). `width` is a relative flex-grow weight (default 1). */
  | B<'columnList', Record<string, never>, undefined>
  | B<'column', { width?: number }, undefined>;

// headings 4-6 from AFFiNE become level 3. LaTeX becomes codeBlock { language: 'latex' }.
// AFFiNE bookmarks/embeds become a paragraph with a Link. Linked-doc embeds become a paragraph with one PageMention.

// ───────────────────────────── Pages ─────────────────────────────
// Notion model: everything is a page; pages nest. AFFiNE folders become pages (see migration rules).

/** Known properties, shown in this order. Values are strings; Revisado is 'YYYY-MM-DD'. Other keys allowed. */
export type PageProps = { Estado?: 'Vigente' | 'Borrador' | 'Por revisar' | 'Desactualizada' | string; Dueño?: string; Revisado?: string; [k: string]: string | undefined };

export interface TreeItem {
  id: string;
  title: string;
  icon: string; // emoji or ''
  children: TreeItem[]; // in sort order; pages in trash are excluded
  restricted?: true; // the page itself is restricted (admins only get the flag)
  editable?: true; // the user may edit it (add subpages, move, trash)
}

export interface Crumb { id: string; title: string; icon: string }

export interface Page {
  id: string;
  parentId: string | null;
  title: string;
  icon: string;
  props: PageProps;
  content: Block[];
  /** child pages (sort order), so the page can list the ones its content does not mention */
  children: { id: string; title: string; icon: string }[];
  /** root → parent (not including the page) */
  crumbs: Crumb[];
  /** true when this page or an ancestor is locked (99 Archivo) or the user may not edit */
  readOnly: boolean;
  restricted?: true; // the page itself is restricted (admins only get the flag)
  /** the user's access to this page (see Access below); 'none' never reaches the client (404) */
  level: Level;
  /** the user may change who can see this page (Full access and not locked, or admin) */
  canShare?: true;
  template?: true; // offered when someone starts an empty page
  fullWidth?: true;
  version: number;
  updatedAt: string; // ISO
  updatedBy: string; // email or 'migración'
}

// ───────────────────────────── Synced blocks and comments ─────────────────────────────
/** Content shared by every `synced` block with this id. Access = the page where it was made (pageId); 404 for the rest. */
export interface SyncedBlock { id: string; pageId: string; content: Block[]; readOnly: boolean; /** pages that show it (visible ones) */ pages: Crumb[]; version: number; updatedAt: string; updatedBy: string }
/** page/connector = sent by a person through the connector; search = a search without results (`times` counts it, `by` is null). */
export interface Feedback { id: number; kind: 'page' | 'connector' | 'search'; page: { id: string; title: string } | null; tool: string | null; text: string; by: string | null; times: number; at: string; resolved: { at: string; by: string } | null }

// ───────────────────────────── History and trash ─────────────────────────────
/** One saved earlier state of a page (the state before an edit). n = the page version it had. */
export interface VersionInfo { n: number; title: string; updatedAt: string; updatedBy: string }
export interface VersionDetail { n: number; title: string; icon: string; props: PageProps; content: Block[]; updatedAt: string; updatedBy: string }
/** A page the user deleted (its subtree is restored with it). parentTitle '' when it was a root page. */
export interface TrashItem { id: string; title: string; icon: string; deletedAt: string; deletedBy: string; parentTitle: string }

// ───────────────────────────── Databases ─────────────────────────────

export type ColumnType = 'title' | 'text' | 'select' | 'multiSelect' | 'date' | 'checkbox' | 'number' | 'url' | 'person' | 'email' | 'phone' | 'files' | 'relation' | 'formula';
export interface SelectOption { id: string; value: string; color: Color }
export interface Column {
  id: string;
  name: string;
  type: ColumnType; // exactly one 'title' column per database, always first
  options?: SelectOption[]; // select / multiSelect
  width?: number; // px, table view
  /** relation: id of the database whose rows are linked (any database the editor can see, this one included) */
  relationDb?: string;
  /** formula: the expression, e.g. if(prop("Monto") > 100, "Alto", "Bajo"); see shared/formula.ts. Never stored per row. */
  formula?: string;
}
/** Cell values by column type: title/text/url/person → string; select → option id | null; multiSelect → option ids;
 *  date → 'YYYY-MM-DD' | null; checkbox → boolean; number → number | null.
 *  email → address string | null; phone → '+52 55 1234 5678' style string | null (digits, + ( ) - . and spaces, 3–30 chars);
 *  files → file ids (string[], from POST /api/files, max 20); relation → row ids of Column.relationDb (string[], max 200);
 *  formula → never written (400); computed from Column.formula. Missing key = empty. */
export type CellValue = string | string[] | number | boolean | null;

/** Footer of a table column. The first group works for every type; number (and numeric formulas) and date add their own. */
export type Calc = 'count' | 'filled' | 'unique' | 'empty' | 'pctEmpty' | 'pctFilled' | 'sum' | 'avg' | 'median' | 'min' | 'max' | 'range' | 'earliest' | 'latest';

export interface DbView {
  id: string;
  name: string;
  type: 'table' | 'board' | 'gallery' | 'list' | 'calendar';
  /** gallery (cards: cover = first image in the row's body, title, up to 3 visible properties) and list (compact rows:
   *  title + visible properties) use `hidden` like the table does. */
  /** board: the select column used for the columns of the board */
  groupBy?: string;
  /** calendar: the date column that places the rows (default: the first one) */
  dateBy?: string;
  /** table: what the footer shows under each column, by column id */
  calc?: Record<string, Calc>;
  hidden?: string[]; // column ids not shown
  sort?: { columnId: string; dir: 'asc' | 'desc' }[];
  filter?: { columnId: string; op: 'contains' | 'is' | 'isEmpty' | 'isNotEmpty'; value?: string }[];
}

export interface Database {
  id: string;
  pageId: string; // page whose content has the { type: 'database' } block
  title: string;
  columns: Column[];
  views: DbView[]; // at least one
  rows: Row[]; // sort order, trash and templates excluded
  templates: Row[]; // rows used as a starting point (icon, cells, body); never listed, searched or linked
  defaultTemplate: string | null; // applied by the app's «Nuevo» buttons
  readOnly: boolean;
  version: number; // version of title/columns/views (rows have their own)
  /** name and content type of the files attached in 'files' cells (only the ones the viewer can see) */
  files?: Record<string, { name: string; type: string }>;
  /** Only with GET /api/databases/:id?display=1 (for the MCP connector): what the cells show as text.
   *  relTitles: title of each related row the viewer can see (by row id); formulas: result per row id and column id ("Error" on failure). */
  display?: { relTitles: Record<string, string>; formulas: Record<string, Record<string, string>> };
}

/** One entry of GET /api/databases: a database the viewer can see (for choosing a relation target). */
export interface DatabaseSummary { id: string; pageId: string; title: string; pageTitle: string; icon: string }

export interface Row {
  id: string;
  databaseId: string;
  cells: Record<string, CellValue>;
  /** the row opened as a page */
  icon: string;
  content: Block[];
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export type Role = 'reader' | 'editor' | 'admin';
export interface Me { email: string; role: Role; canEdit: boolean; isAdmin: boolean; homePageId: string | null; orgName: string /* ORG_NAME, may be '' */; domain: string /* ALLOWED_DOMAIN */; settings: Settings }
/** Workspace settings (admins change them). homePageId/archivePageId null = not chosen: home is then the first root page, and there is no archive.
 *  labels: names shown instead of the built-in property keys and states ('Estado', 'Vigente'…); the stored values never change. */
export interface Settings { homePageId: string | null; archivePageId: string | null; labels: Record<string, string> }
export const LABEL_KEYS = { props: ['Estado', 'Dueño', 'Revisado'], states: ['Vigente', 'Borrador', 'Por revisar', 'Desactualizada'] } as const;
export interface Member { email: string; role: 'editor' | 'admin'; fixed: boolean /* from ADMIN_EMAILS */; addedBy: string | null; addedAt: string | null }
/** Notion-like page access. A page with `access` set decides for itself and its subpages; one without inherits from the
 *  nearest ancestor that has it, else from the workspace default. A person's level is the highest of `everyone`
 *  ("Todos en <org>") and every grant to them or to a group they are in. Admins always have 'full'.
 *  full = edit + share, edit = edit, view = read, none = the page does not exist for them (404). Locked pages stay read-only. */
export type Level = 'none' | 'view' | 'edit' | 'full';
export interface Grant { type: 'user' | 'group'; id: string /* email or group id */; level: Level }
export interface Access { everyone: Level; grants: Grant[] }
export interface AccessChange { at: string; by: string; before: Access | null; after: Access | null }
export interface PageAccess {
  own: Access | null; // null = inherits
  effective: Access; // what applies now
  inheritedFrom: { id: string; title: string } | null; // when own is null: the ancestor it comes from (null = workspace default)
  level: Level; // the asking user's level
  canShare: boolean;
  log: AccessChange[]; // newest first, max 20 (only for those who can share)
}
export interface Group { id: string; name: string; members: string[]; fixed: string[] /* from EDITOR_EMAILS, not editable */ }
// TreeItem/Page gain `restricted?: true` when the page itself is restricted (lock icon in UI); admins only see the flag.

// ───────────────────────────── HTTP API ─────────────────────────────
// All under /api, JSON, session cookie (Google sign-in, @ALLOWED_DOMAIN). Errors: { error: string, message: string (in the user's language) }.
// Writes (POST/PATCH/DELETE) require: a session whose email is an editor, and an Origin header equal to PUBLIC_URL's origin.
// Every update sends the version it was based on; if it is stale the server answers
// 409 { error: 'conflict', message, current: <the current object> } and changes nothing. Never last-write-wins.
//
// GET    /api/me                        → Me
//
// ── Users and access (Google account = user). Roles: every @ALLOWED_DOMAIN address is a 'reader' without being listed; 'editor' and
//    'admin' live in the members table. ADMIN_EMAILS (env) are always admins (bootstrap, can't be demoted from the UI).
//    Admins edit everything they can see and manage members and access.
//    Page access (see Access above): a page whose level is 'none' is invisible: absent from tree, search, children,
//    mentions titles ("Página restringida"), databases/rows/files/versions/trash; GET → 404 (never 403, so existence does
//    not leak). A visible page under a hidden parent shows at the top of the tree.
// GET    /api/members                   → Member[]                     (admins only)
// PUT    /api/members/:email            { role: 'editor' | 'admin' } → Member   (admins only; @ALLOWED_DOMAIN emails only)
// DELETE /api/members/:email            → { ok: true }  (back to reader; admins only; ADMIN_EMAILS cannot be removed)
// GET    /api/pages/:id/access          → PageAccess (anyone who can see the page)
// PUT    /api/pages/:id/access          { access: Access | null } → PageAccess (Full access on the page, not locked, or admin;
//                                        null = inherit again; a non-admin must keep Full access; every change is logged)
// PUT    /api/settings { homePageId?, archivePageId?, labels? } → Settings (admins)
// GET    /api/access/default            → Access (workspace default: everyone = view, Editores = edit)
// PUT    /api/access/default            Access → Access (admins only)
// GET    /api/groups                    → Group[]
// POST   /api/groups                    { name } → Group (admins only)
// PATCH  /api/groups/:id                { name?, members? } → Group (admins only; members replaces the list)
// DELETE /api/groups/:id                → { ok: true } (admins only; 'editores' cannot be deleted; its grants are removed)
//    Writes need Edit (or Full) on the page they touch; a new root page needs Edit in the workspace default (Me.canEdit).
//    Moving a page that inherits to a place with different access, or restoring one to the root, needs Full access on it.
//    'editor' role = member of the Editores group (PUT /api/members role 'editor' adds to it).
//
// ── Service access for the MCP (wiki-mcp): Authorization: Bearer <MCP_SERVICE_TOKEN> plus X-Acting-User: <email>.
//    The request acts as that user with that user's role and visibility (constant-time token compare; no Origin check
//    for bearer requests; no token configured = bearer refused). Every write is attributed to the acting user.
// GET    /api/tree                      → TreeItem[]
// GET    /api/pages/:id                 → Page                                         (404 if missing or in trash)
// POST   /api/pages                     { parentId: string | null, title?, icon?, afterId? } → Page
// PATCH  /api/pages/:id                 { version, title?, icon?, props?, content? } → Page (version + 1; a page_versions row is written)
// POST   /api/pages/:id/move            { parentId: string | null, afterId?: string | null } → { ok: true }   (no cycles)
// DELETE /api/pages/:id                 → { ok: true }   (soft delete: page and its subtree go to trash)
// GET    /api/search?q=                 → { id, title, icon, path: string, snippet: string }[]  (max 50; accents/case ignored)
//    With ?done=1, or from the connector, a search without results is counted (text only, not who).
// PUT    /api/pages/:id/options         { template?, fullWidth? } → Page  (Edit; no new version)
// POST   /api/pages/:id/duplicate       → Page  (Edit on it and on its parent; subpages the user sees, databases and files are copied)
// GET    /api/templates                 → Crumb[]  (visible pages marked as template)
// POST   /api/pages/:id/apply-template  { templateId } → Page  (only into a page without content)
// POST   /api/synced                    { pageId, content } → SyncedBlock  (Edit on the page; no database or synced block inside)
// GET    /api/synced/:id                → SyncedBlock
// PATCH  /api/synced/:id                { version, content } → SyncedBlock
// POST   /api/feedback                  { kind: 'page' | 'connector', pageId?, tool?, text } → { ok: true }  (anyone; 20 per hour)
// GET    /api/feedback?pageId=          → Feedback[]  (a page: who can edit it; without pageId: admins)
// PATCH  /api/feedback/:id              { resolved: boolean } → { ok: true }
// GET    /api/pages/:id/versions        → VersionInfo[]  (newest first, max 100; readers may read)
// GET    /api/pages/:id/versions/:n     → VersionDetail
// POST   /api/pages/:id/restore-version { version, n } → Page  (same optimistic check: stale version → 409; writes a new version, history is kept; locked → 403)
// GET    /api/trash                     → TrashItem[]  (top-level deleted pages only, newest first)
// POST   /api/pages/:id/restore         → { ok: true }  (page + the subtree deleted with it; under the old parent if that is live, else at the root)
// GET    /api/databases                 → DatabaseSummary[]  (visible ones only, max 500)
// GET    /api/databases/:id             → Database
// POST   /api/databases                 { pageId } → Database (empty: title column + 1 table view)
// PATCH  /api/databases/:id             { version, title?, columns?, views?, defaultTemplate? } → Database
// POST   /api/databases/:id/duplicate   { pageId } → Database (independent copy owned by pageId: same title/columns/views, rows copied with cells + body, new ids; editors only)
// POST   /api/databases/:id/rows        { cells?, afterId?, templateId?, template? } → Row  (template: true makes a template)
// POST   /api/databases/:id/rows/bulk   { rows: cells[] } → { ids }   (at the end, all or nothing, max 2000)
// POST   /api/databases/:id/rows/delete { ids } → { ok: true }
// PATCH  /api/rows/:id                  { version, cells?, icon?, content? } → Row   (cells is a partial merge by column id)
// POST   /api/rows/:id/move             { afterId: string | null } → { ok: true }     (order within the database)
// DELETE /api/rows/:id                  → { ok: true }
// POST   /api/rows/:id/restore          → { ok: true }     (undo DELETE: soft-deleted row comes back; same permissions)
// GET    /api/files/:id                 → the file bytes (safe images and PDF inline, the rest as a download; Cache-Control private, max-age=3600)
// POST   /api/files                     raw body of any type, max 25 MB, ?pageId=&name= → { url: 'file:<id>' }
//
// Auth routes (server-rendered): GET /auth/login?next=, GET /auth/callback, GET /auth/logout.
// Everything else that is not /api, /auth or /assets serves the web app's index.html (client-side routing):
//   /            → home (the page chosen as home, else the first root page)
//   /p/:id       → page
//   /buscar?q=   → search results

