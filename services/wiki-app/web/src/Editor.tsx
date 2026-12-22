import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core';
import { SideMenuExtension, SuggestionMenu } from '@blocknote/core/extensions';
import { en, es } from '@blocknote/core/locales';
import { BlockNoteView } from '@blocknote/mantine';
import { DragHandleMenu, getDefaultReactSlashMenuItems, BlockColorsItem, RemoveBlockItem, SideMenu, SideMenuController, SuggestionMenuController, useComponentsContext, useCreateBlockNote, useExtensionState, type DefaultReactSuggestionItem } from '@blocknote/react';
import type { Block } from '../../shared/contract.ts';
import { columnDropCursor, insertColumns } from './columns';
import { SYNC_CLIP } from './Blocks';
import { ApiError, createDatabase, createPage, createSynced, duplicateDatabase, getDatabase, patchDatabase, resolveFileUrl, uploadFile } from './api';
import { COLOR_LABEL, NOTION_COLORS, schema, type WikiEditor } from './schema';
import { allPages, norm, refreshTree, showToast, uid } from './store';
import { PageIcon } from './ui';
import { lang, tr } from '../../shared/i18n.ts';

const DICT = lang() === 'es' ? es : en;

function CalloutColorItem({ editor }: { editor: WikiEditor }) {
  const C = useComponentsContext()!;
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => (s ? editor.getBlock(s.blockId) : undefined) }) as { id: string; type: string; props: Record<string, unknown> } | undefined;
  if (!block) return null;
  if (block.type !== 'callout') return null;
  return (
    <C.Generic.Menu.Root position="right" sub portalElement={null}>
      <C.Generic.Menu.Trigger sub><C.Generic.Menu.Item className="bn-menu-item" subTrigger>Color</C.Generic.Menu.Item></C.Generic.Menu.Trigger>
      <C.Generic.Menu.Dropdown sub className="bn-menu-dropdown n-color-menu">
        {NOTION_COLORS.map((c) => (
          <C.Generic.Menu.Item key={c} className="bn-menu-item" onClick={() => editor.updateBlock(block.id, { props: { color: c } } as never)} checked={block.props.color === c}>
            <span className={`n-swatch n-cb-${c}`} />{COLOR_LABEL[c]}
          </C.Generic.Menu.Item>
        ))}
      </C.Generic.Menu.Dropdown>
    </C.Generic.Menu.Root>
  );
}

// "Convertir en…" like Notion. Only blocks with plain inline text can change type (not images, tables, dividers, databases).
const TURN_INTO: { label: string; type: string; props?: Record<string, unknown> }[] = [
  { label: tr('Texto'), type: 'paragraph' }, { label: tr('Título 1'), type: 'heading', props: { level: 1 } }, { label: tr('Título 2'), type: 'heading', props: { level: 2 } },
  { label: tr('Título 3'), type: 'heading', props: { level: 3 } }, { label: tr('Lista con viñetas'), type: 'bulletListItem' }, { label: tr('Lista numerada'), type: 'numberedListItem' },
  { label: tr('Lista de tareas'), type: 'checkListItem' }, { label: tr('Lista desplegable'), type: 'toggleListItem' }, { label: tr('Cita'), type: 'quote' },
  { label: tr('Aviso'), type: 'callout' }, { label: tr('Código'), type: 'codeBlock' },
];
const isCurrent = (b: { type: string; props: Record<string, unknown> }, t: (typeof TURN_INTO)[number]) => b.type === t.type && (b.type !== 'heading' || b.props.level === t.props?.level);

function TurnIntoItem({ editor }: { editor: WikiEditor }) {
  const C = useComponentsContext()!;
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => (s ? editor.getBlock(s.blockId) : undefined) }) as { id: string; type: string; props: Record<string, unknown>; content: unknown } | undefined;
  if (!block || !Array.isArray(block.content)) return null;
  // One block: clicking the ⋮⋮ handle selects just that block, so a multi-block conversion is not reachable from here.
  const turn = (t: (typeof TURN_INTO)[number]) => editor.updateBlock(block.id, { type: t.type, props: t.props ?? {} } as never);
  return (
    <C.Generic.Menu.Root position="right" sub portalElement={null}>
      <C.Generic.Menu.Trigger sub><C.Generic.Menu.Item className="bn-menu-item" subTrigger>{tr('Convertir en')}</C.Generic.Menu.Item></C.Generic.Menu.Trigger>
      <C.Generic.Menu.Dropdown sub className="bn-menu-dropdown n-turn-menu">
        {TURN_INTO.map((t) => <C.Generic.Menu.Item key={t.label} className="bn-menu-item" checked={isCurrent(block, t)} onClick={() => turn(t)}>{t.label}</C.Generic.Menu.Item>)}
      </C.Generic.Menu.Dropdown>
    </C.Generic.Menu.Root>
  );
}

function DuplicateItem({ editor }: { editor: WikiEditor }) {
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => (s ? editor.getBlock(s.blockId) : undefined) }) as { id: string } | undefined;
  const C = useComponentsContext()!;
  if (!block) return null;
  const strip = (b: Record<string, unknown>): Record<string, unknown> => ({ ...b, id: undefined, children: ((b.children as Record<string, unknown>[]) ?? []).map(strip) });
  return <C.Generic.Menu.Item className="bn-menu-item" onClick={() => { const b = editor.getBlock(block.id); if (b) editor.insertBlocks([strip(b as never) as never], b.id, 'after'); }}>{tr('Duplicar')}</C.Generic.Menu.Item>;
}

/** Moves the block into a synced block, so it can be shown on other pages too. */
function SyncItem({ editor, pageId }: { editor: WikiEditor; pageId: string }) {
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => (s ? editor.getBlock(s.blockId) : undefined) }) as { id: string; type: string } | undefined;
  const C = useComponentsContext()!;
  if (!block || UNSYNCABLE.has(block.type) || block.type === 'columnList') return null;
  return <C.Generic.Menu.Item className="bn-menu-item" onClick={async () => {
    const b = editor.getBlock(block.id); if (!b) return;
    try { const s = await createSynced(pageId, [b as unknown as Block]); if (editor.getBlock(b.id)) editor.replaceBlocks([b.id], [{ type: 'synced', props: { syncId: s.id } } as never]); }
    catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo completar la acción.')); }
  }}>{tr('Sincronizar bloque')}</C.Generic.Menu.Item>;
}
const UNSYNCABLE = new Set(['synced', 'database', 'linkedDatabase']);

// Dropping across the edge of a synced block (two editors, one inside the other) makes the outer one delete the synced block, so that drop is refused.
const editorOf = (t: EventTarget | null) => (t instanceof Element ? t.closest('.bn-editor') : null);
let dragFrom: Element | null = null, refused = false; // the ⠿ handle is drawn outside its editor, so its menu sets dragFrom itself
addEventListener('dragstart', (e) => { dragFrom = editorOf(e.target); refused = false; }, true);
addEventListener('dragend', () => { if (refused) showToast(tr('Para mover algo dentro o fuera de un bloque sincronizado, córtalo y pégalo.')); dragFrom = null; refused = false; }, true);
for (const type of ['dragover', 'drop']) addEventListener(type, (ev) => {
  const e = ev as DragEvent, to = editorOf(e.target);
  refused = !!dragFrom && dragFrom !== to && !!(dragFrom.closest('.n-sync') || to?.closest('.n-sync')); // `to` may be null: a drop beside the page still lands in it
  if (!refused) { if (type === 'drop') dragFrom = null; return; } // no dragend follows when the drop removes the ⠿ that was dragged
  e.stopImmediatePropagation(); e.preventDefault(); e.dataTransfer!.dropEffect = 'none'; // the browser then ends the drag without a drop
}, true);

// Extra Spanish words for the slash menu (BlockNote's own aliases miss "título", "tarea", "código", "separador"…).
const SLASH_ES: Record<string, string> = {
  heading: 'titulo', heading_2: 'titulo subtitulo', heading_3: 'titulo subtitulo', toggle_heading: 'titulo toggle desplegable', toggle_heading_2: 'titulo toggle desplegable', toggle_heading_3: 'titulo toggle desplegable',
  toggle_list: 'toggle desplegable', bullet_list: 'bullet vinetas puntos', numbered_list: 'numerada numeros', check_list: 'checklist tarea tareas todo pendientes',
  code_block: 'codigo', divider: 'separador linea raya', file: 'pdf adjunto', paragraph: 'texto parrafo', quote: 'cita',
};
const slashFilter = (items: (DefaultReactSuggestionItem & { key?: string })[], query: string) => {
  const q = norm(query.trim());
  return items.filter((i) => !q || norm([i.title, ...(i.aliases ?? []), SLASH_ES[i.key ?? ''] ?? ''].join(' ')).includes(q));
};

function pageItems(editor: WikiEditor, query: string): DefaultReactSuggestionItem[] {
  const words = norm(query).split(/\s+/).filter(Boolean); // "politica vac" finds "Política de vacaciones"
  const seen = new Map<string, number>();
  return allPages().filter((p) => { const t = norm(p.title); return words.every((w) => t.includes(w)); }).slice(0, 10).map((p) => {
    const title = p.title || tr('Sin título'), n = seen.get(title) ?? 0; seen.set(title, n + 1);
    return {
      // BlockNote keys menu rows by title and pages often share one: invisible suffixes keep React from showing stale rows that insert the wrong page.
      title: title + '\u200b'.repeat(n), subtext: p.path || undefined, icon: <PageIcon icon={p.icon} />,
      onItemClick: () => editor.insertInlineContent([{ type: 'pageMention', props: { pageId: p.id } }, ' ']),
    };
  });
}

export function RichEditor({ initial, editable, pageId, nested, menus, onChange, onEditor, children }: { nested?: string /* id of the synced block this editor is inside of */; menus?: HTMLElement | null /* where a nested editor draws its menus */; initial: Block[]; editable: boolean; pageId: string; onChange?: (editor: WikiEditor) => void; onEditor?: (editor: WikiEditor) => void; children?: ReactNode }) {
  const editor = useCreateBlockNote({
    schema,
    dictionary: { ...DICT, placeholders: { ...DICT.placeholders, default: tr('Escribe algo o \'/\' para comandos') } },
    initialContent: initial.length ? (initial as never) : undefined,
    uploadFile: async (f: File) => {
      try { return await uploadFile(f, pageId); }
      catch (err) { showToast(err instanceof ApiError && err.status === 413 ? tr('El archivo pesa más de 25 MB.') : tr('No se pudo subir el archivo.')); throw err; }
    },
    resolveFileUrl,
    dropCursor: columnDropCursor,
    // A database handles its own mouse. If ProseMirror also took the press, it would scroll to the cursor's line and a dragged card would land on another day.
    _tiptapOptions: { editorProps: { handleDOMEvents: { mousedown: (_, e) => !!(e.target as Element).closest?.('.n-db-block') } } },
    // Plain multi-line text (no HTML) → one paragraph per line. BlockNote's default turns it into one paragraph with soft breaks;
    // markdown-looking text and rich pastes still go through the default handler.
    pasteHandler: ({ event, defaultPasteHandler }) => {
      const dt = event.clipboardData;
      const sync = !nested && SYNC_CLIP.exec(dt?.getData('text/plain') ?? '')?.[1];
      if (sync) { insertOrUpdateBlockForSlashMenu(editor, { type: 'synced', props: { syncId: sync } } as never); return true; }
      const plainOnly = !!dt && dt.types.includes('text/plain') && !['text/html', 'blocknote/html', 'text/markdown', 'vscode-editor-data', 'Files'].some((t) => dt.types.includes(t));
      return defaultPasteHandler(plainOnly && /\n/.test(dt.getData('text/plain').trim()) ? { plainTextAsMarkdown: false } : undefined);
    },
  }, []);
  useMemo(() => { editor.isEditable = editable; }, [editor, editable]);
  // On a page that starts with a block without text (contents, video, database), the editor would start with that block selected,
  // and the first Backspace after using a menu would delete it. Start in the first line of text instead.
  useEffect(() => {
    if (!editable || Array.isArray(editor.document[0]?.content)) return;
    const first = editor.document.find((b) => Array.isArray(b.content));
    if (first) editor.setTextCursorPosition(first, 'start');
  }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps
  // Tab never moves focus out of the editor: BlockNote only handles it when the block can nest (not on the first block, for example).
  useEffect(() => {
    const el = editor.domElement; if (!el || !editable) return;
    const h = (e: KeyboardEvent) => { if (e.key === 'Tab' && !e.defaultPrevented) e.preventDefault(); };
    el.addEventListener('keydown', h);
    return () => el.removeEventListener('keydown', h);
  }, [editor, editable]);
  // A database block must own its database: a block whose id is already used earlier in this page, or belongs to another page
  // (duplicated, copied, pasted), gets its own copy of the database.
  const dbChecked = useRef(new Set<string>());
  const dbBusy = useRef(new Set<string>());
  const ensureOwnDatabases = (ed: WikiEditor) => {
    if (!editable || nested) return;
    const seen = new Set<string>();
    for (const b of ed.document) {
      if (b.type !== 'database') continue;
      const dbId = (b.props as { databaseId: string }).databaseId;
      if (!dbId || dbBusy.current.has(b.id)) continue;
      const dup = seen.has(dbId); seen.add(dbId);
      if (!dup && dbChecked.current.has(dbId)) continue;
      dbBusy.current.add(b.id);
      void (async () => {
        try {
          if (!dup && (await getDatabase(dbId)).pageId === pageId) { dbChecked.current.add(dbId); return; }
          const copy = await duplicateDatabase(dbId, pageId);
          dbChecked.current.add(copy.id);
          if (ed.getBlock(b.id)) ed.updateBlock(b.id, { props: { databaseId: copy.id } } as never);
        } catch { showToast(tr('No se pudo copiar la base de datos.')); } finally { dbBusy.current.delete(b.id); }
      })();
    }
  };
  useEffect(() => onEditor?.(editor), [editor]); // eslint-disable-line react-hooks/exhaustive-deps
  // BlockNote keeps toggle open/closed state only in the DOM and the server does not keep block ids,
  // so remember it per page + toggle position in this browser (like Notion). shortcut: inserting a toggle above shifts the saved positions.
  useEffect(() => {
    const KEY = `kw.toggles.${nested ?? pageId}`;
    const read = (): number[] => JSON.parse(localStorage.getItem(KEY) ?? '[]');
    const el = editor.domElement; if (!el) return;
    const buttons = () => [...el.querySelectorAll<HTMLElement>('.bn-toggle-button')].filter((b) => b.closest('.bn-editor') === el); // not the ones of a synced block inside
    const onClick = (e: Event) => {
      const b = (e.target as Element).closest<HTMLElement>('.bn-toggle-button'); if (!b || b.closest('.bn-editor') !== el) return;
      setTimeout(() => { const i = buttons().indexOf(b); const set = new Set(read()); if (b.getAttribute('aria-expanded') === 'true') set.add(i); else set.delete(i); localStorage.setItem(KEY, JSON.stringify([...set])); }, 0);
    };
    el.addEventListener('click', onClick);
    const t = setTimeout(() => { const bs = buttons(); for (const i of read()) if (bs[i]?.getAttribute('aria-expanded') === 'false') bs[i].click(); }, 100);
    return () => { clearTimeout(t); el.removeEventListener('click', onClick); };
  }, [editor, pageId, nested]);
  const slashItems = async (query: string) => {
    const items = getDefaultReactSlashMenuItems(editor) as unknown as (DefaultReactSuggestionItem & { group?: string; key?: string })[];
    const basic = items.find((i) => i.key === 'paragraph')?.group ?? tr('Bloques básicos');
    const mkDb = (board: boolean) => async () => {
      try {
        let db = await createDatabase(pageId);
        if (board) {
          const col = { id: uid(), name: tr('Estado'), type: 'select' as const, options: [{ id: uid(), value: tr('Por hacer'), color: 'gray' as const }, { id: uid(), value: tr('En curso'), color: 'blue' as const }, { id: uid(), value: tr('Listo'), color: 'green' as const }] };
          db = await patchDatabase(db.id, { version: db.version, columns: [...db.columns, col], views: [{ id: uid(), name: tr('Tablero'), type: 'board', groupBy: col.id }, ...db.views] });
        }
        insertOrUpdateBlockForSlashMenu(editor, { type: 'database', props: { databaseId: db.id } } as never);
      } catch { showToast(tr('No se pudo crear la base de datos.')); }
    };
    const extra: (DefaultReactSuggestionItem & { group: string; key: string })[] = [
      { key: 'callout', title: tr('Recuadro'), subtext: tr('Destaca un texto con un ícono'), aliases: ['callout', 'recuadro', 'nota', 'aviso'], group: basic, icon: <span>💡</span>, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'callout' } as never) },
      ...[2, 3, 4].map((n) => ({ key: `columns-${n}`, title: tr('{0} columnas', n), subtext: tr('{0} columnas lado a lado', n), aliases: ['columnas', 'columns', 'dos columnas', 'tres columnas', 'cuatro columnas', 'dividir'], group: basic, icon: <span>▥</span>, onItemClick: () => insertColumns(editor, n) })),
      { key: 'toc', title: tr('Índice'), subtext: tr('Lista de los títulos de la página'), aliases: ['toc', 'table of contents', 'indice', 'contenido', 'tabla de contenido'], group: basic, icon: <span>☰</span>, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'toc' } as never) },
      { key: 'embed', title: tr('Insertar'), subtext: tr('Video, Figma o Google Docs dentro de la página'), aliases: ['embed', 'insertar', 'video', 'youtube', 'vimeo', 'loom', 'figma', 'google', 'docs', 'drive', 'iframe'], group: basic, icon: <span>▶</span>, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'embed' } as never) },
      { key: 'synced', title: tr('Bloque sincronizado'), subtext: tr('El mismo contenido en varias páginas'), aliases: ['synced', 'sincronizado', 'sync', 'copia'], group: basic, icon: <span>⇄</span>, onItemClick: async () => {
        try { const s = await createSynced(pageId, []); insertOrUpdateBlockForSlashMenu(editor, { type: 'synced', props: { syncId: s.id } } as never); } catch (e) { showToast(e instanceof ApiError ? e.message : tr('No se pudo completar la acción.')); }
      } },
      { key: 'db-table', title: tr('Base de datos: tabla'), subtext: tr('Tabla con propiedades'), aliases: ['database', 'base de datos', 'tabla', 'table'], group: tr('Bases de datos'), icon: <span>▦</span>, onItemClick: mkDb(false) },
      { key: 'db-board', title: tr('Base de datos: tablero'), subtext: tr('Tablero estilo kanban'), aliases: ['database', 'base de datos', 'tablero', 'board', 'kanban'], group: tr('Bases de datos'), icon: <span>▥</span>, onItemClick: mkDb(true) },
      { key: 'db-linked', title: tr('Vista enlazada de una base'), subtext: tr('La misma base de datos, con sus propias vistas'), aliases: ['linked', 'database', 'base de datos', 'enlazada', 'vista', 'existente'], group: tr('Bases de datos'), icon: <span>↗</span>, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'linkedDatabase' } as never) },
      { key: 'new-page', title: tr('Página'), subtext: tr('Crea una subpágina aquí'), aliases: ['page', 'pagina', 'subpagina', 'subpágina'], group: tr('Bases de datos'), icon: <span>📄</span>, onItemClick: async () => {
        try {
          const np = await createPage({ parentId: pageId, title: '' });
          await refreshTree();
          editor.insertInlineContent([{ type: 'pageMention', props: { pageId: np.id } }, ' ']);
        } catch { showToast(tr('No se pudo crear la subpágina.')); }
      } },
      { key: 'page-link', title: tr('Enlace a página'), subtext: tr('Menciona otra página de la wiki'), aliases: ['mention', 'mencion', 'enlace', 'link', 'pagina'], group: tr('Bases de datos'), icon: <span>↗</span>, onItemClick: () => editor.getExtension(SuggestionMenu)?.openSuggestionMenu('@', { deleteTriggerCharacter: true }) },
    ];
    const at = items.map((i) => i.group).lastIndexOf(basic);
    items.splice(at + 1, 0, ...extra.filter((i) => i.group === basic && !(nested && i.key === 'synced')));
    return slashFilter([...items, ...extra.filter((i) => i.group !== basic && !(nested && i.key.startsWith('db-')))], query);
  };

  // Clicking the blank space under the last block continues writing there (Notion does the same).
  const focusEnd = (e: React.MouseEvent) => {
    e.preventDefault();
    const last = editor.document[editor.document.length - 1];
    if (!last) return editor.focus();
    if (Array.isArray(last.content) && last.type !== 'codeBlock') editor.setTextCursorPosition(last, 'end'); // below a code block, start a new paragraph
    else editor.setTextCursorPosition(editor.insertBlocks([{ type: 'paragraph' }], last, 'after')[0], 'end');
    editor.focus();
  };
  return (
    <>
    <BlockNoteView editor={editor} portalElements={menus ? { default: menus } : undefined} theme="light" editable={editable} slashMenu={false} sideMenu={false} onChange={() => {
        const bad: string[] = [];
        if (nested) editor.forEachBlock((b) => { if (UNSYNCABLE.has(b.type)) bad.push(b.id); return true; });
        if (bad.length) { editor.removeBlocks(bad); showToast(tr('Un bloque sincronizado no puede contener otro bloque sincronizado ni una base de datos')); return; } // the server refuses them too
        onChange?.(editor); ensureOwnDatabases(editor);
      }}
      formattingToolbar={editable} linkToolbar={editable} filePanel={editable} tableHandles={editable}>
      {editable && <>
        <SuggestionMenuController triggerCharacter="/" getItems={slashItems} />
        <SuggestionMenuController triggerCharacter="@" getItems={async (q) => pageItems(editor, q)} />
        <SuggestionMenuController triggerCharacter="[[" getItems={async (q) => pageItems(editor, q)} />
        <SideMenuController sideMenu={(props) => (
          <div style={{ display: 'contents' }} onDragStart={() => { dragFrom = editor.domElement ?? null; }}>
          <SideMenu {...props} dragHandleMenu={(p) => (
            <DragHandleMenu {...p}>
              <RemoveBlockItem>{tr('Eliminar')}</RemoveBlockItem><DuplicateItem editor={editor} /><TurnIntoItem editor={editor} /><BlockColorsItem>{tr('Colores')}</BlockColorsItem>
              <CalloutColorItem editor={editor} />{!nested && <SyncItem editor={editor} pageId={pageId} />}
            </DragHandleMenu>
          )} />
          </div>
        )} />
      </>}
      {children}
    </BlockNoteView>
    {!nested && <div className="n-nested-ui" />}
    {editable && !nested && <div className="n-tail" onMouseDown={focusEnd} />}
    </>
  );
}
