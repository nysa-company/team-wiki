# wiki-app

Notion-like wiki: `server/` (Express + Postgres, Node type stripping, no build), `web/` (React + BlockNote, Vite), `shared/contract.ts` (blocks and API). Design: `../../docs/architecture.md`. The UI comes in Spanish and English.

- **Server tests:** `cd server && npm run typecheck && npm test` (needs Postgres: `docker run -d --name wiki-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=wikiapp -p 5433:5432 postgres:16`).
- **Web unit tests:** `cd web && npm test`.
- **E2E (79):** server on :3100 with `AUTH_DEV_LOGIN=true ALLOWED_DOMAIN=example.com ORG_NAME=Acme DEFAULT_LANG=es ADMIN_EMAILS=dev@example.com VERSION_SNAPSHOT_MS=0`, then `cd web && npm run build && E2E_BASE_URL=http://localhost:3100 E2E_EMAIL=dev@example.com E2E_READER_EMAIL=reader@example.com E2E_SNAPSHOT_EVERY_SAVE=1 npx playwright test`. Each test creates pages with unique names; never look one up by a fixed name.
- `AUTH_DEV_LOGIN` never in production (the server refuses to start).
- **Texts:** every visible text goes through `tr('Texto en español')` (`shared/i18n.ts`); the Spanish text is the key and `shared/i18n/en.ts` holds the English. A missing key fails the typecheck. Translate only when showing: stored values (`Estado`, `Vigente`, group id `editores`) never change. Page content is never translated.
- **Settings** (home page, archive, own names) live in `app_meta` key `settings`; show property names and states with `useLabel()`.
- **Search:** if the stored text format changes, bump `SEARCH_VERSION` in `server/src/db/migrate.ts`; it reindexes once at boot. ñ is not n.
- **Files:** any type up to 25 MB; only safe images and PDF render inline, the rest downloads (`nosniff` + CSP `sandbox`; SVG downloads).
- **Concurrent edits** merge per block in `web/src/merge.ts`. Service (MCP) edits always save a version so they can be reverted.
- **Tables** break out to the page width (`useBreakout`); the sticky header uses a transform (`useStickyHead`) because `position: sticky` fails inside a horizontal scroller.
- **Columns** are our own code in `web/src/columns.ts` (clean-room spec: `../../docs/columns-spec.md`).
- Fixtures: invented text only.
