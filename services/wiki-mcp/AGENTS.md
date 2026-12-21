# wiki-mcp

MCP server for the wiki (`wiki-app`): Google sign-in, audited writes. Also redirects old viewer links (`VIEWER_HOSTS`, `/leer`) in `src/wikiapp/redirect.ts`.

- Node 22 + TypeScript via type stripping (`node file.ts`), no build. Use `import type` for types and `.ts` extensions in imports.
- Checks: `npm run typecheck`, `npm test` (unit), `npm run test:e2e` (needs a local wiki-app, see `test/e2e/databases.test.ts`).
- Never put real wiki content, emails or secrets in fixtures, tests, logs or commits. Secrets come from env vars.
- Never point tests or scripts at a live wiki unless the task says so explicitly.
- Don't add dependencies without a reason in the commit message.
