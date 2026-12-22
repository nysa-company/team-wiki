# Architecture (for contributors)

## Layout

```
services/
  wiki-app/
    shared/contract.ts     types + HTTP API contract shared by server and web (types only)
    shared/formula.ts      formula evaluator (no eval)
    server/src/            Express API, auth, store (SQL), access rules, search text
      db/schema.sql        tables; db/migrate.ts runs it at boot
    server/test/           node:test unit/integration tests (need Postgres)
    web/src/               React app (Editor, Database, Access, History, Trash…)
    web/e2e/               Playwright tests
    Dockerfile             builds web, runs server
  wiki-mcp/
    src/server/            MCP server, tools.ts + db-tools.ts, write guard
    src/auth/              OAuth 2.1 provider (Google sign-in), PKCE, token store
    src/wikiapp/           backend that calls the wiki-app API; markdown<->blocks; safe file download
    src/db/store.ts        SQLite: clients, tokens, append-only audit log
    test/unit, test/e2e
```

## Stack

Node 22 with **type stripping** (`node src/main.ts`, no build step for the servers; use `import type` and `.ts` extensions), Express 5, `pg`, `zod`, TypeScript (typecheck only). Web: React 19, Vite, BlockNote 0.58 (editor) with Mantine, `@dnd-kit` (board view), react-router. Tests: `node:test` and Playwright. MCP: `@modelcontextprotocol/sdk`.

## Data model

Defined in `server/src/db/schema.sql` and `shared/contract.ts`.

- `pages`: tree via `parent_id` and `sort`; `content` is BlockNote JSON; `props` (Estado, Dueño, Revisado…); `access` (jsonb or null); `locked`; soft delete with `deleted_at`; `version` for optimistic concurrency; `search_text`.
- `page_versions`: earlier states of a page (history).
- `pages.template` and `pages.full_width` are options: changing them does not touch `version`. Templates of a database are `db_rows` with `template = true`, never listed among its rows.
- `databases` (columns and views as JSON) and `db_rows` (cells by column id, optional page body, soft delete).
- `files`: bytes in `bytea`, with name and content type.
- `synced_blocks`: content shared by several pages; owned by one page, whose access applies. Its text is indexed only on that page.
- `feedback`: comments from agents and searches without results.
- `groups`, `group_members`, `members` (admins), `access_log`, `app_meta`.

Every update sends the version it was based on. A stale version gets `409` with the current object; nothing is overwritten silently.

## Access resolution

Code: `server/src/access.ts`.

1. Build the chain of `access` values from the page up through its ancestors.
2. The **nearest** non-null `access` decides; if none, use the workspace default (`everyone: view`, Editors group `edit`).
3. Inside that one `Access`, a person's level is the **max** of `everyone`, grants to their email, and grants to groups they belong to. Order: `none < view < edit < full`.
4. Admins (`ADMIN_EMAILS` or members with role admin) are always `full`.
5. `none` means 404 on every route. A visible page under a hidden parent appears at the top of the tree.
6. Locked pages stay read-only whatever the level. Moving an inheriting page to a place with different access, or restoring one to the root, needs `full`.

## Search

On each save, `searchTextOf` stores a folded copy of title, body and properties in `search_text` (lowercase, accents removed, one output character per input character, **ñ kept distinct**). Queries are folded the same way, words are stemmed lightly (plural), and matched with `ILIKE` (a `pg_trgm` GIN index is created when the extension is available). With few hits, page titles with edit distance 1–2 also match. Database row text is indexed in `db_rows.search_text`. If you change the stored text format, bump `SEARCH_VERSION` in `db/migrate.ts`: it re-indexes once at start.

## Versions

A save writes a `page_versions` row for the previous state at most once per person per `VERSION_SNAPSHOT_MS` (10 minutes), except edits by the MCP service, which always snapshot so `revertir` works on each change. Restoring writes a snapshot first, then a new version.

## Concurrent edits

`web/src/merge.ts` merges block by block when a save hits a `409`. It conflicts only when both sides changed the same block or field.

## Running tests

wiki-app server (needs Postgres):

```bash
docker run -d --name wiki-test-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=wikiapp -p 5433:5432 postgres:16
cd services/wiki-app/server && npm ci && npm run typecheck && npm test
```

Tests use `DATABASE_URL` if set, else `postgres://postgres:dev@localhost:5433/wikiapp` (the container above).

wiki-app web unit tests: `cd services/wiki-app/web && npm ci && npm test`.

End to end (Playwright). Start the server on port 3100, then run the tests:

```bash
cd services/wiki-app/server
AUTH_DEV_LOGIN=true ADMIN_EMAILS=dev@example.com VERSION_SNAPSHOT_MS=0 PUBLIC_URL=http://localhost:3100 \
  ALLOWED_DOMAIN=example.com SESSION_KEY=<32+ chars> DATABASE_URL=<postgres url> PORT=3100 node src/main.ts
cd ../web && npm run build
E2E_BASE_URL=http://localhost:3100 E2E_EMAIL=dev@example.com E2E_READER_EMAIL=reader@example.com \
  E2E_SNAPSHOT_EVERY_SAVE=1 npx playwright test
```

Each test creates uniquely named pages, so they pile up in the test database; use a throwaway one.

wiki-mcp: `cd services/wiki-mcp && npm ci && npm run typecheck && npm test`. `npm run test:e2e` needs a local wiki-app (`WIKI_APP_E2E_URL`, `WIKI_APP_E2E_TOKEN`).

Rules: fixtures use invented text only, never real content or emails (use `@example.com`).
