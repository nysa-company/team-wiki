# Team Wiki

![Editing a page](docs/images/demo.gif)

A self-hosted, Notion-like team wiki: nested pages, a block editor, databases, per-page sharing and a built-in **MCP server** so AI agents (Claude, ChatGPT…) can read and edit the wiki as the person who signed in. Everything lives in your own Postgres.

![A page with the sidebar tree](docs/images/home.png)

## Features

- Pages that nest in a sidebar tree (drag to reorder or nest)
- Block editor: slash menu, columns, toggles, callouts, tables, code, embeds, table of contents, synced blocks, `@` page mentions
- Page templates and duplicate page
- Images and files (up to 25 MB), served safely
- Databases: table, board, gallery, list and calendar views; relations, formulas, totals, row templates, linked views, CSV import and export
- Search that ignores accents and tolerates typos
- Sharing like Notion: full / edit / view / none, for everyone, people or groups, inherited down the tree
- Page history and trash, with restore
- Concurrent edits merge block by block
- Works on a phone
- English and Spanish: each person picks their language
- MCP server: 20 tools, Google sign-in per person, read-only connections, every agent write is logged and can be reverted

Tour with screenshots: [features.md](docs/features.md).

## Why

- **Own your data.** One Postgres database. `pg_dump` is your backup.
- **No per-seat pricing.** Run it on any host that runs Docker.
- **AI agents as first-class users.** Agents see only what the person who connected them can see, and they leave an audit trail.

## Quick start (local, dev login)

You need Docker and Node 22.18+.

```bash
docker run -d --name wiki-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=wiki -p 5433:5432 postgres:16
cd services/wiki-app/web && npm ci && npm run build
cd ../server && npm ci
PUBLIC_URL=http://localhost:3100 DATABASE_URL=postgres://postgres:dev@localhost:5433/wiki SESSION_KEY=dev-session-key-dev-session-key-0000 ALLOWED_DOMAIN=example.com ORG_NAME=Acme ADMIN_EMAILS=dev@example.com AUTH_DEV_LOGIN=true node src/main.ts
# then open http://localhost:3100/auth/dev?email=dev@example.com
```

`AUTH_DEV_LOGIN` skips Google and lets anyone sign in as any `@ALLOWED_DOMAIN` address. The server refuses to start with it when `NODE_ENV=production`. For a real deployment see [self-hosting.md](docs/self-hosting.md).

## Docs

| | |
|---|---|
| [features.md](docs/features.md) | Tour of every feature |
| [mcp.md](docs/mcp.md) | Connect AI agents; the 20 tools; safety model |
| [self-hosting.md](docs/self-hosting.md) | Architecture, env vars, Google OAuth, Docker, backups, upgrades |
| [architecture.md](docs/architecture.md) | For contributors: layout, data model, access rules, tests |

## Status

Early. The interface comes in English and Spanish ([add a language](CONTRIBUTING.md#add-a-language)). The MCP tool **names** are in Spanish (`buscar`, `leer_pagina`…) so existing connections keep working; their descriptions and answers follow `DEFAULT_LANG`. Sign-in is Google only and limited to one email domain (`ALLOWED_DOMAIN`); there are no guests or public links yet.

## License

[MIT](LICENSE). The editor uses BlockNote (`@blocknote/core`, `mantine`, `react`), which stays under its own license, MPL-2.0.
