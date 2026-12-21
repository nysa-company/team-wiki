// Side-by-side columns on BlockNote's core (MPL-2.0) layout blocks. Clean-room: written from docs/columns-spec.md,
// never from @blocknote/xl-multi-column (GPL).
import { createBlockSpec, createExtension, fragmentToBlocks, getNearestBlockPos, getNodeById, insertOrUpdateBlockForSlashMenu, type BlockNoteEditor } from '@blocknote/core';
import type { DropCursorOptions } from '@blocknote/core/extensions';
import { Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

type AnyEditor = BlockNoteEditor<any, any, any>;
type AnyBlock = { id: string; type: string; props: { width?: number }; children: AnyBlock[] };

const EDGE = 0.1; // share of a block's width that counts as its right edge when dropping
const GRAB = 20; // px on each side of the divider where it can be grabbed
const MIN_WIDTH = 0.5;

const frame = (className: string, style: Partial<CSSStyleDeclaration>) => {
  const dom = document.createElement('div');
  dom.className = className;
  Object.assign(dom.style, style);
  return dom;
};
const columnEl = (width: number) => frame('bn-block-column', { flexGrow: String(width) });
const listEl = () => frame('bn-block-column-list', { display: 'flex' });

// ---- dropping a block on the left or right edge of another ----

type Edge = { pos: number; id: string; side: 'left' | 'right' };

function edgeAt(view: EditorView, e: DragEvent): Edge | null {
  const at = view.posAtCoords({ left: e.clientX, top: e.clientY });
  if (!at) return null;
  const { doc } = view.state;
  let { posBeforeNode: pos, node } = getNearestBlockPos(doc, at.pos);
  const $pos = doc.resolve(pos);
  if ($pos.parent.type.name === 'column') { pos = $pos.before(); node = $pos.parent; }
  const el = view.nodeDOM(pos);
  if (!(el instanceof HTMLElement)) return null;
  const r = el.getBoundingClientRect();
  const side = e.clientX <= r.left ? 'left' : e.clientX >= r.right - r.width * EDGE ? 'right' : null;
  return side && { pos, id: node.attrs.id as string, side };
}

export const columnDropCursor: DropCursorOptions = {
  hooks: {
    computeDropPosition: ({ view, event, defaultPosition }) => {
      const edge = edgeAt(view, event);
      return edge ? { pos: edge.pos, orientation: `block-vertical-${edge.side}` } : defaultPosition;
    },
  },
};

const has = (blocks: AnyBlock[], id: string): boolean => blocks.some((b) => b.id === id || has(b.children, id));

function dropBeside(editor: AnyEditor, dragged: AnyBlock[], { id, side }: Edge, moved: boolean) {
  const target = editor.getBlock(id) as AnyBlock | undefined;
  if (!target || !dragged.length || has(dragged, id) || dragged.some((b) => b.type === 'columnList')) return;
  if (target.type === 'column' && target.children.every((c) => dragged.some((b) => b.id === c.id))) return;
  editor.transact((tr) => {
    // The originals get a temporary id, so the moved copies keep theirs and the originals can still be removed (which also tidies emptied columns).
    const old = moved ? dragged.flatMap((b) => {
      const at = getNodeById(b.id, tr.doc);
      if (!at) return [];
      tr.setNodeAttribute(at.posBeforeNode, 'id', `${b.id}-moved`);
      return [`${b.id}-moved`];
    }) : [];
    const added = { type: 'column', props: { width: 1 }, children: dragged };
    if (target.type === 'column') {
      const cols = (editor.getParentBlock(id) as unknown as AnyBlock).children;
      const avg = cols.reduce((sum, c) => sum + c.props.width!, 0) / cols.length;
      if (avg !== 1) for (const c of cols) editor.updateBlock(c.id, { props: { width: c.props.width! / avg } });
      editor.insertBlocks([added], id, side === 'left' ? 'before' : 'after');
    } else {
      const kept = { type: 'column', props: { width: 1 }, children: [editor.getBlock(id)!] };
      editor.replaceBlocks([id], [{ type: 'columnList', children: side === 'left' ? [added, kept] : [kept, added] }]);
    }
    if (old.length) editor.removeBlocks(old);
    editor.setTextCursorPosition(dragged.at(-1)!.id, 'end');
  });
  editor.focus();
}

// ---- resizing by dragging the divider ----

type Hover = { list: number; column?: number };
const hoverKey = new PluginKey<Hover | null>('columnHover');

/** The column list under the pointer and, near a divider, the column on its left. */
function hoverAt(view: EditorView, e: MouseEvent): { list: HTMLElement; column?: HTMLElement } | null {
  const list = e.target instanceof Element && view.dom.contains(e.target) ? e.target.closest<HTMLElement>('.bn-block-column-list') : null;
  if (!list) return null;
  const cols = [...list.children].filter((c): c is HTMLElement => c.classList.contains('bn-block-column'));
  const column = cols.slice(0, -1).find((c, i) => {
    const { right } = c.getBoundingClientRect();
    return Math.abs(e.clientX - right) < GRAB && cols[i + 1].getBoundingClientRect().left >= right - 1; // stacked on a phone: nothing to resize
  });
  return { list, column };
}

const posOf = (view: EditorView, el: HTMLElement) => view.posAtDOM(el, 0) - 1;

function resizePlugin() {
  const setHover = (view: EditorView, next: Hover | null) => {
    const cur = hoverKey.getState(view.state);
    if (cur?.list !== next?.list || cur?.column !== next?.column) view.dispatch(view.state.tr.setMeta(hoverKey, { next }).setMeta('addToHistory', false));
  };
  const hover = (view: EditorView, e: MouseEvent) => {
    const h = view.editable ? hoverAt(view, e) : null;
    setHover(view, h && { list: posOf(view, h.list), column: h.column && posOf(view, h.column) });
  };
  return new Plugin<Hover | null>({
    key: hoverKey,
    state: {
      init: () => null,
      apply: (tr, cur) => {
        const meta = tr.getMeta(hoverKey) as { next: Hover | null } | undefined;
        if (meta) return meta.next;
        return cur && tr.docChanged ? { list: tr.mapping.map(cur.list), column: cur.column === undefined ? undefined : tr.mapping.map(cur.column) } : cur;
      },
    },
    props: {
      decorations: (state) => {
        const h = hoverKey.getState(state);
        if (!h) return null;
        const mark = (pos: number | undefined, type: string, cls: string) => {
          const node = pos === undefined ? null : state.doc.nodeAt(pos);
          return node?.type.name === type ? [Decoration.node(pos!, pos! + node.nodeSize, { class: cls })] : [];
        };
        return DecorationSet.create(state.doc, [...mark(h.list, 'columnList', 'bn-column-list-hovered'), ...mark(h.column, 'column', 'bn-column-resize-border')]);
      },
      handleDOMEvents: {
        mousedown: (view, e) => {
          const left = e.button === 0 && e.detail < 2 && !e.shiftKey && view.editable ? hoverAt(view, e)?.column : undefined;
          if (!left) return false;
          // The first letters of a column are inside the grab zone: still put the caret there, without the native drag-to-select.
          e.preventDefault();
          const caret = view.posAtCoords({ left: e.clientX, top: e.clientY });
          if (caret) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(caret.pos))));
          view.focus();
          const right = left.nextElementSibling as HTMLElement;
          const at = [left, right].map((el) => view.state.doc.nodeAt(posOf(view, el))!);
          const [wl, wr] = at.map((n) => n.attrs.width as number);
          const px = left.getBoundingClientRect().width;
          const min = Math.min(MIN_WIDTH, (wl + wr) / 2);
          let width = wl;
          const show = (l: number) => { left.style.flexGrow = String(l); right.style.flexGrow = String(wl + wr - l); };
          // Captured and stopped, so the floating block menu neither follows the pointer nor swallows the events.
          const move = (ev: MouseEvent) => { ev.stopPropagation(); width = Math.min(Math.max((wl * (px + ev.clientX - e.clientX)) / px, min), wl + wr - min); show(width); };
          const up = (ev: MouseEvent) => {
            window.removeEventListener('mousemove', move, true);
            window.removeEventListener('mouseup', up, true);
            // One transaction at the end, so a single undo restores the widths. The ids are looked up again: the page may have changed meanwhile.
            const found = at.map((n) => getNodeById(n.attrs.id as string, view.state.doc));
            if (width !== wl && found[0] && found[1]) view.dispatch(view.state.tr.setNodeAttribute(found[0].posBeforeNode, 'width', width).setNodeAttribute(found[1].posBeforeNode, 'width', wl + wr - width));
            else show(wl);
            hover(view, ev);
          };
          window.addEventListener('mousemove', move, true);
          window.addEventListener('mouseup', up, true);
          return true;
        },
      },
    },
    view: (view) => {
      // On the document, not the editor: the pointer can leave the editor sideways. The side menu floats over the divider, so it keeps the hover.
      const onMove = (e: MouseEvent) => { if (!(e.target instanceof Element && e.target.closest('.bn-side-menu'))) hover(view, e); };
      document.addEventListener('mousemove', onMove);
      return { destroy: () => document.removeEventListener('mousemove', onMove) };
    },
  });
}

const columnsExtension = createExtension(({ editor }) => ({
  key: 'columns',
  prosemirrorPlugins: [
    resizePlugin(),
    new Plugin({
      props: {
        handleDrop: (view, event, slice, moved) => {
          const edge = slice.openStart === 0 ? edgeAt(view, event) : null;
          if (!edge) return false;
          event.preventDefault();
          dropBeside(editor, fragmentToBlocks(slice.content) as unknown as AnyBlock[], edge, moved);
          return true;
        },
      },
    }),
  ],
}));

// ---- blocks ----

export const columnList = createBlockSpec(
  { type: 'columnList', propSchema: {}, content: 'none', layoutOnly: true, children: { allow: ['column'], min: 2 } },
  { meta: { draggable: false }, renderFrame: () => { const dom = listEl(); return { dom, slot: dom }; }, toExternalHTML: () => { const dom = listEl(); return { dom, childrenDOM: dom }; } },
  [columnsExtension()],
);

export const column = createBlockSpec(
  { type: 'column', propSchema: { width: { default: 1 } }, content: 'none', layoutOnly: true, placeable: 'namedOnly', children: { exclude: ['columnList'] } },
  {
    renderFrame: (block) => {
      let { width } = block.props;
      const dom = columnEl(width);
      // Only on a real change: a redraw while the divider is being dragged must not undo the preview.
      return { dom, slot: dom, update: (b) => { if (b.props.width !== width) { width = b.props.width; dom.style.flexGrow = String(width); } } };
    },
    experimental_keyboard: { emptyChildEnter: 'stay' },
    toExternalHTML: (block) => { const dom = columnEl(block.props.width); return { dom, childrenDOM: dom }; },
  },
);

export function insertColumns(editor: AnyEditor, count: number) {
  const list = { type: 'columnList', children: Array.from({ length: count }, () => ({ type: 'column', children: [{ type: 'paragraph' }] })) };
  const { parentBlock } = editor.getTextCursorPosition();
  // A column can't hold a column list directly: it goes after the whole layout.
  const outer = parentBlock?.type === 'column' ? editor.getParentBlock(parentBlock) : undefined;
  const added = outer ? editor.insertBlocks([list], outer, 'after')[0] : insertOrUpdateBlockForSlashMenu(editor, list);
  editor.setTextCursorPosition((added as unknown as AnyBlock).children[0].children[0].id, 'start');
}
