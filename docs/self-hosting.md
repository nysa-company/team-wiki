# Self-hosting

You run two small services and one Postgres database.

```mermaid
flowchart LR
  B[Browser] -->|HTTPS, Google sign-in| W[wiki-app<br/>Express + React]
  W --> P[(Postgres)]
  A[AI agent<br/>Claude, ChatGPT…] -->|MCP over HTTPS<br/>Google sign-in| M[wiki-mcp]
  M -->|"HTTP API<br/>Bearer service token<br/>+ X-Acting-User: email"| W
  M --> S[(SQLite volume<br/>tokens + audit log)]
```

- **wiki-app** serves the web app and the JSON API, and owns all wiki data in Postgres.
- **wiki-mcp** is optional. It talks to the agent and calls the wiki-app API on the person's behalf. It keeps its own small SQLite file (OAuth tokens and the audit log), so it needs a **persistent volume** and must run as **one instance**.

Requirements: Node 22.18+ (only if you do not use Docker), Postgres 16 (other recent versions should work; `pg_trgm` is used for search if available, not required), HTTPS in front of both services (any reverse proxy or platform).

## 1. Google OAuth client

Both services sign people in with Google. Create an OAuth client (type *Web application*) in the Google Cloud console. Using one client for both is fine.

- **Authorized redirect URIs**
  - `<PUBLIC_URL>/auth/callback` (wiki-app), e.g. `https://wiki.example.com/auth/callback`
  - `<MCP_URL>/google/callback` (wiki-mcp), e.g. `https://wiki-mcp.example.com/google/callback`
- Scopes requested: `openid email`.
- If you use Google Workspace, set the consent screen to *Internal* so only your organization can sign in. Either way the apps also enforce `ALLOWED_DOMAIN`.
- Changes can take a few minutes to apply (`redirect_uri_mismatch` until then).

## 2. Environment variables

Generate secrets yourself (`openssl rand -hex 32`). Never commit them.

### wiki-app

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PUBLIC_URL` | yes | – | Public address, e.g. `https://wiki.example.com`. Writes must carry an `Origin` equal to this. |
| `DATABASE_URL` | yes | – | Postgres connection string. |
| `SESSION_KEY` | yes | – | Secret that signs session cookies. At least 32 characters. |
| `GOOGLE_CLIENT_ID` | yes* | – | Google OAuth client id. |
| `GOOGLE_CLIENT_SECRET` | yes* | – | Google OAuth client secret. |
| `ALLOWED_DOMAIN` | yes | – | Only emails `@<domain>` can sign in. |
| `ORG_NAME` | no | empty | Your organization's name, shown as "<name> Wiki". Empty shows just "Wiki". |
| `DEFAULT_LANG` | no | `en` | Language until a person picks theirs: `en` or `es`. |
| `ADMIN_EMAILS` | no | empty | Comma list of permanent admins. They cannot be demoted from the UI. Set at least one. |
| `EDITOR_EMAILS` | no | empty | Comma list of fixed members of the Editors group. `*` = everyone is an editor. |
| `DENY_EMAILS` | no | empty | Comma list of blocked emails; takes effect on every request. |
| `MCP_SERVICE_TOKEN` | no | none | Enables the service API used by `wiki-mcp`. Without it, bearer access is refused. |
| `PORT` | no | `3100` (`3000` in the Docker image) | Listen port. |
| `WEB_DIST` | no | `../web/dist` | Where the built web app is, relative to `server/`. |
| `VERSION_SNAPSHOT_MS` | no | `600000` | Minimum time between saved history versions per person. `0` = every save (tests). |
| `AUTH_DEV_LOGIN` | no | `false` | Dev only: `/auth/dev?email=` signs in anyone in the domain. Refuses to start with `NODE_ENV=production`. |

\* Not needed when `AUTH_DEV_LOGIN=true`.

### wiki-mcp

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `BASE_URL` | yes | – | Public address of the MCP server, e.g. `https://wiki-mcp.example.com`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | – | Google OAuth client. |
| `DATA_DIR` | yes (`/data` in the image) | – | Folder for the SQLite file. Mount a volume. |
| `WIKI_APP_URL` | yes | – | Internal URL of wiki-app, e.g. `http://wiki-app:3000`. |
| `WIKI_APP_TOKEN` | yes | – | Same value as wiki-app's `MCP_SERVICE_TOKEN`. |
| `WIKI_APP_PUBLIC_URL` | yes | – | Public address of the wiki, used in file links and redirects. |
| `ALLOWED_DOMAIN` | yes | – | Same rule as wiki-app. |
| `ORG_NAME` | no | empty | Same as wiki-app; shown on the consent page and to agents. |
| `DEFAULT_LANG` | no | `en` | Language of the consent page, tool descriptions and answers: `en` or `es`. Use the same value as wiki-app. |
| `ADMIN_EMAILS` | no | empty | Who may call `revertir`. Separate from wiki-app's list. |
| `DENY_EMAILS` | no | empty | Blocked users. |
| `WRITES_ENABLED` | no | `false` | Must be `true` for any write tool to work. |
| `WRITES_PER_HOUR` | no | `1000` | Most writes one person can make per hour through the connector. Whole number, no commas. |
| `ALLOWED_HOSTS` | no | host of `BASE_URL` | Accepted `Host` headers. |
| `VIEWER_HOSTS` | no | empty | Extra hostnames that redirect to the wiki. Leave empty. |
| `PORT` | no | `3000` | Listen port. |

Use the same `WIKI_APP_TOKEN`/`MCP_SERVICE_TOKEN` only on the private network between the two services; anyone holding it can act as any user.

## 3. Build and run with Docker

Each service has a Dockerfile; the **build context is the service folder**.

```bash
docker build -t wiki-app services/wiki-app
docker build -t wiki-mcp services/wiki-mcp

docker network create wiki
docker run -d --name wiki-pg --network wiki -e POSTGRES_PASSWORD=<pw> -e POSTGRES_DB=wiki -v wiki-pgdata:/var/lib/postgresql/data postgres:16

docker run -d --name wiki-app --network wiki -p 3000:3000 \
  -e PUBLIC_URL=https://wiki.example.com \
  -e DATABASE_URL=postgres://postgres:<pw>@wiki-pg:5432/wiki \
  -e SESSION_KEY=<random> -e GOOGLE_CLIENT_ID=<id> -e GOOGLE_CLIENT_SECRET=<secret> \
  -e ALLOWED_DOMAIN=example.com -e ORG_NAME=Acme -e ADMIN_EMAILS=you@example.com \
  -e MCP_SERVICE_TOKEN=<random> wiki-app

docker run -d --name wiki-mcp --network wiki -p 3001:3000 -v wiki-mcp-data:/data \
  -e BASE_URL=https://wiki-mcp.example.com \
  -e GOOGLE_CLIENT_ID=<id> -e GOOGLE_CLIENT_SECRET=<secret> \
  -e ALLOWED_DOMAIN=example.com -e ORG_NAME=Acme -e ADMIN_EMAILS=you@example.com \
  -e WIKI_APP_URL=http://wiki-app:3000 -e WIKI_APP_TOKEN=<same as MCP_SERVICE_TOKEN> \
  -e WIKI_APP_PUBLIC_URL=https://wiki.example.com -e WRITES_ENABLED=true wiki-mcp
```

Put a reverse proxy with TLS in front of ports 3000 and 3001. Both images run as the non-root `node` user. The wiki-mcp volume must be writable by that user. Health checks: `GET /healthz` on both.

**Any platform works.** Platforms such as Railway, Fly.io or Render only need: one service per Dockerfile, a Postgres add-on, a volume for wiki-mcp, the environment variables above, and a private URL for `WIKI_APP_URL`. (On Railway, volumes are mounted as root; set `RAILWAY_RUN_UID=0` on wiki-mcp.)

## 4. First start

1. wiki-app creates its tables on boot. The first page you create becomes the home page unless a page titled "Portada de la wiki" exists.
2. Sign in with an `ADMIN_EMAILS` account. Admins manage groups, members and default access in settings.
3. Optional: connect an agent, see [mcp.md](mcp.md).

## Backups

All wiki data (pages, versions, files, databases, groups) is in Postgres:

```bash
pg_dump --format=custom "$DATABASE_URL" > wiki-$(date +%F).dump
pg_restore --clean --dbname "$DATABASE_URL" wiki-2026-01-01.dump
```

`pg_dump` must be the same major version as the server or newer. Run it every day (cron, or your platform's scheduled volume backups), keep copies somewhere else, and **try a restore** now and then in an empty database, never over the live one:

```bash
createdb wiki_restore && pg_restore --no-owner --dbname wiki_restore wiki-2026-01-01.dump
psql wiki_restore -c "select (select count(*) from pages) pages, (select count(*) from db_rows) rows, (select count(*) from files) files"
```

The counts should match the live wiki. Uploaded files are stored in the database too, so one dump is the whole wiki. Also back up the wiki-mcp volume (`DATA_DIR`) if you want to keep its audit log and sign-ins; losing it only signs agents out and clears the `revertir` history.

## Upgrading

Pull the new code, rebuild the images and restart. Migrations are idempotent and run at every boot (guarded by a Postgres advisory lock, so several instances starting together are safe). If the search text format changed, the app re-indexes once at start. Take a `pg_dump` first.
