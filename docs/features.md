# Features

A tour of what the wiki does. The interface comes in English and Spanish.

## Pages and the sidebar tree

Everything is a page, and pages nest, like in Notion. The sidebar shows the tree; **drag a page** onto another to nest it, or between two pages to reorder. The home page is the one an admin picks (page menu **···** → **Use as home page**), or the first root page if none is picked. **Drag the sidebar's edge** to change its width (double-click resets it); each browser remembers its own.

![Page and sidebar](images/home.png)

## The editor

Type `/` for the slash menu. Blocks: headings, bulleted/numbered/check lists, toggles (toggle lists and toggle headings), quotes, dividers, tables, code blocks, callouts (emoji + color), images, files, columns (2 to 4, side by side), databases, sub-pages, and the ones below. Type `@` or `[[` to mention another page; the mention shows the page's live icon and title.

![Slash menu](images/slash-menu.png)

![Columns](images/columns.png)

- **Table of contents**: lists the page's headings and follows them as you write. Click one to jump to it.
- **Embed**: paste a link to YouTube, Vimeo, Loom, Figma, Google Docs, Sheets, Slides, Forms or Drive and it shows inside the page. Any other link shows as a plain link. What people see in an embed still depends on that service's own sharing.
- **Synced block**: the same content on several pages. Turn a block into one from its handle menu (or type `/`), copy it from its label, and paste it on another page. Editing any copy changes all of them. It belongs to the page where it was created: people who cannot see that page do not see the block, and only people who can edit that page can edit it. It cannot hold a database or another synced block. Text moves in and out by cut and paste, not by dragging. If two people edit it at the same moment, the second is asked to reload; it is not merged, and its earlier versions are kept in the database but not shown in **History**.

![Table of contents, synced block and linked view](images/new-blocks.png)

## Page options

The page menu (**···**) has:

- **Full width**: uses the whole window for the text.
- **Duplicate page**: copies the page, its sub-pages and its databases next to the original. Sub-pages you cannot see are not copied.
- **Use as template**: the page is then offered under **Start with a template** on every empty page, to whoever can see it. Using it copies its content, databases included; the template never changes.

![Templates on an empty page](images/templates.png)

## Images and files

Upload any file type, up to **25 MB**. Only images (png, jpeg, gif, webp, avif) and PDF are shown in the browser. Everything else downloads under its own name and is never executed (`nosniff` + a sandboxing `Content-Security-Policy`). SVG is treated as a download. Files follow page access: if you cannot see the page, you cannot get its files.

## Databases

A database lives inside a page. Views: **table**, **board** (kanban, grouped by a select column), **gallery** (cards with the first image of the row), **list** and **calendar** (a month, by a date property; drag a card to change its date). Each row also opens as a page.

Property types: title, text, select, multi-select, date, checkbox, number, URL, person, email, phone, files, **relation** (link rows of another database you can see) and **formula** (own evaluator, no `eval`; e.g. `if(prop("Amount") > 100, "High", "Low")`). Views support sort, filter and hidden columns.

![Database table](images/database-table.png)

![Database board](images/database-board.png)

![Database calendar](images/database-calendar.png)

- **Totals**: under each table column, **Calculate** shows a count, sum, average, median, range, earliest date and so on, over the rows the view shows.
- **Row templates**: the arrow next to **New** creates templates for that database, with properties and page content already filled in. Mark one with the star to use it for every new row.
- **Linked view**: `/` → *Linked view of a database* shows a database on another page. The rows are the same; the views, filters and sorting belong to that page. People without access to the original see nothing.
- **CSV**: the database menu (**···**) exports the current view and imports a file (up to 2,000 rows). The import shows first which columns match, which are new and how many values do not fit. **Undo** removes the imported rows; properties the import created stay.

## Search

Search ignores case and accents, handles singular/plural, tolerates typos in page titles, and also looks inside page properties and database rows. **ñ is not n** (`año` ≠ `ano`). Ranking: exact title, title starts with, whole word, contains. An admin can pick an **archive** page (page menu **···** → **Use as archive**); it and everything under it rank last.

![Search](images/search.png)

## Sharing and access

Each page has a **Share** button. Levels:

| Level | Can |
|---|---|
| Full access | edit and change sharing |
| Can edit | edit |
| Can view | read |
| No access | the page does not exist for them (404 everywhere: tree, search, files, history, MCP) |

Access can be given to **everyone** (everyone with an account in your domain), to **people**, and to **groups**. A page with no access of its own **inherits** from the nearest parent that has one; if none does, the **default access** applies (everyone can view, the Editors group can edit). A person's level is the highest one they get from any source. Admins always have full access.

![Share dialog](images/share.png)

## Groups and members

Admins manage groups (the **Editors** group always exists), members and the workspace default access in settings. The people allowed in are everyone with an account in `ALLOWED_DOMAIN`; there are no guests yet.

![Groups settings](images/settings-groups.png)

## Page properties and names

Pages can have a **Status** (Current, Draft, Needs review, Outdated), an **Owner** and a **Reviewed** date. Admins can rename any of them, statuses included, in **Settings → Names**. Only the shown name changes; the stored values stay the same, so nothing breaks if you rename again.

![Names settings](images/settings-names.png)

## Comments from agents

People can report a wrong page, or a problem with the connector, from their AI agent (see [mcp.md](mcp.md)). Admins read them in **Settings → Comments**, next to the searches that found nothing, counted without saying who searched. A page's editors see that page's comments in its **···** menu.

![Comments](images/settings-comments.png)

## Languages

English and Spanish. Each person picks theirs at the bottom of the sidebar; until they do, they see `DEFAULT_LANG`. Page content is never translated.

## History and restore

Every page keeps versions: **one per person every 10 minutes** while they edit. Open the history, preview any version, and restore it. Restoring first saves the current state as a version, so nothing is lost.

![History](images/history.png)

## Trash

Deleting sends a page and its sub-pages to the trash. Restore brings the whole subtree back (under the old parent if it still exists, otherwise at the root). There is no permanent delete in the app.

## Locked folders

A page can be marked `locked`: it and everything under it become read-only for everyone, even people with full access, and only admins change its access. Today this is set in the database (`pages.locked = true`); there is no button for it.

## Concurrent edits

Two people (or a person and an agent) can edit the same page. When a save finds a newer version, the editor **merges by block**. Only when both changed the same block does it ask you to reload.

## Mobile

The layout adapts to phones (under 820 px wide): the sidebar becomes a slide-in drawer, and columns stack vertically on narrow screens (under 640 px).

![A page on a phone](images/mobile.png)

![Sharing on a phone](images/mobile-share.png)
