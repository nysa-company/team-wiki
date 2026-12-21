# Team wiki

A general, self-hosted, Notion-like wiki (`services/wiki-app`) and its MCP server (`services/wiki-mcp`). Start with `README.md` and `docs/architecture.md`.

- **Never name a real organization, person, customer or host** in code, docs, tests or screenshots. Use Acme and example.com. Anything that differs per deployment is an environment variable (`ORG_NAME`, `ALLOWED_DOMAIN`, `PUBLIC_URL`...).
- Each service has its own `package.json`: `npm ci && npm test` inside it.
- Never add a `@blocknote/xl-*` package (GPL). The project is MIT.
