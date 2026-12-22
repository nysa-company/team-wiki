import { useRef, useState } from 'react';
import { BlockNoteSchema, createCodeBlockSpec, createExtension, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import { column, columnList } from './columns';
import { EmojiPicker } from './emoji';
import { navigateTo, usePageInfo } from './store';
import { PageIcon } from './ui';
import { DatabaseView } from './Database';
import { EmbedBlock, LinkedDatabaseBlock, SyncedView, TocBlock } from './Blocks';
import { tr } from '../../shared/i18n.ts';

export const NOTION_COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const;
export const COLOR_LABEL: Record<string, string> = { default: tr('Predeterminado'), gray: tr('Gris'), brown: tr('Café'), orange: tr('Naranja'), yellow: tr('Amarillo'), green: tr('Verde'), blue: tr('Azul'), purple: tr('Morado'), pink: tr('Rosa'), red: tr('Rojo') };

// Enter inside a callout adds a line (like Notion); Enter on an empty last line leaves the callout.
const calloutEnter = createExtension({
  key: 'calloutEnter',
  keyboardShortcuts: {
    Enter: ({ editor }) => {
      const block = editor.getTextCursorPosition().block;
      if (block.type !== 'callout' || editor.getSelection()) return false;
      const { selection, schema } = editor.prosemirrorState;
      const { $from, empty } = selection;
      if (!empty) return false;
      if ($from.parentOffset === $from.parent.content.size && $from.parent.lastChild?.type.name === 'hardBreak') {
        editor.transact((tr) => tr.delete($from.pos - 1, $from.pos));
        editor.setTextCursorPosition(editor.insertBlocks([{ type: 'paragraph' }], block, 'after')[0], 'start');
      } else editor.transact((tr) => tr.replaceSelectionWith(schema.nodes.hardBreak.create()));
      return true;
    },
  },
});

const callout = createReactBlockSpec(
  { type: 'callout', propSchema: { emoji: { default: '💡' }, color: { default: 'default' } }, content: 'inline' },
  {
    render: ({ block, editor, contentRef }) => {
      const btn = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(false);
      return (
        <div className={`n-callout n-cb-${block.props.color}`}>
          <button ref={btn} type="button" className="n-callout-icon" contentEditable={false} aria-label={tr('Cambiar ícono del recuadro')} disabled={!editor.isEditable} onClick={() => setOpen(true)}>{block.props.emoji}</button>
          {open && <EmojiPicker anchor={btn.current} onClose={() => setOpen(false)} onPick={(e) => e && editor.updateBlock(block, { props: { emoji: e } })} />}
          <div className="n-callout-text" ref={contentRef} />
        </div>
      );
    },
    parse: (el) => (el.dataset.callout !== undefined ? { emoji: el.dataset.callout || '💡', color: el.dataset.color || 'default' } : undefined),
  },
  [calloutEnter],
);

const database = createReactBlockSpec(
  { type: 'database', propSchema: { databaseId: { default: '' } }, content: 'none' },
  { render: ({ block }) => <div className="n-db-block" contentEditable={false}><DatabaseView databaseId={block.props.databaseId} /></div> },
);

const linkedDatabase = createReactBlockSpec(
  { type: 'linkedDatabase', propSchema: { databaseId: { default: '' }, views: { default: '' } }, content: 'none' },
  { render: ({ block, editor }) => <div className="n-db-block" contentEditable={false}><LinkedDatabaseBlock block={block} editor={editor as never} /></div> },
);
const toc = createReactBlockSpec({ type: 'toc', propSchema: {}, content: 'none' }, { render: ({ editor }) => <TocBlock editor={editor as never} /> });
const embed = createReactBlockSpec({ type: 'embed', propSchema: { url: { default: '' } }, content: 'none' }, { render: ({ block, editor }) => <EmbedBlock block={block} editor={editor as never} /> });
const synced = createReactBlockSpec({ type: 'synced', propSchema: { syncId: { default: '' } }, content: 'none' }, { render: ({ block, editor }) => <SyncedView block={block} editor={editor as never} /> });

export function PageMentionView({ pageId }: { pageId: string }) {
  const info = usePageInfo(pageId);
  if (!info) return <span className="n-mention n-mention-off" contentEditable={false}><PageIcon icon="" size={16} /><span className="n-mention-t">{tr('Página restringida')}</span></span>;
  return (
    <a className="n-mention" href={`/p/${pageId}`} contentEditable={false} onClick={(e) => { e.preventDefault(); navigateTo(`/p/${pageId}`); }}>
      <PageIcon icon={info.icon} size={16} />
      <span className="n-mention-t">{info.title || tr('Sin título')}</span>
    </a>
  );
}

const pageMention = createReactInlineContentSpec(
  { type: 'pageMention', propSchema: { pageId: { default: '' } }, content: 'none' },
  { render: ({ inlineContent }) => <PageMentionView pageId={inlineContent.props.pageId} /> },
);

// Without supportedLanguages BlockNote shows no language picker. Ids match what the import and the ``` shortcut already stored (text, js, json, latex).
const codeBlock = createCodeBlockSpec({
  supportedLanguages: {
    text: { name: tr('Texto') }, js: { name: 'JavaScript', aliases: ['javascript'] }, ts: { name: 'TypeScript', aliases: ['typescript'] }, python: { name: 'Python', aliases: ['py'] },
    sql: { name: 'SQL' }, json: { name: 'JSON' }, html: { name: 'HTML' }, css: { name: 'CSS' }, bash: { name: 'Bash', aliases: ['sh', 'shell'] }, java: { name: 'Java' },
    go: { name: 'Go' }, yaml: { name: 'YAML', aliases: ['yml'] }, markdown: { name: 'Markdown', aliases: ['md'] }, latex: { name: 'LaTeX' },
  },
});

export const schema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, codeBlock, callout: callout(), database: database(), linkedDatabase: linkedDatabase(), toc: toc(), embed: embed(), synced: synced(), columnList: columnList(), column: column() },
  inlineContentSpecs: { ...defaultInlineContentSpecs, pageMention: pageMention },
});
export type WikiEditor = typeof schema.BlockNoteEditor;

