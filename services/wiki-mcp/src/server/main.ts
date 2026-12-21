import { Store } from '../db/store.ts';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { selectBackend } from './select-backend.ts';

const config = loadConfig();
const store = Store.open(config.dataDir);
const { kind, backend, close } = selectBackend(process.env, store);
console.log(`wiki-mcp: backend = ${kind}`);
if (kind === 'stub') console.warn('wiki-mcp: using STUB wiki backend (WIKI_APP_URL not set)');

try { await backend.start?.(); } catch (e) { console.error(`wiki-mcp: startup failed: ${(e as Error).message}`); process.exit(1); }

// '::' is dual-stack (IPv4 + IPv6), which Railway's public and private networking need.
const server = createApp({ config, store, backend }).listen(config.port, '::', () => console.log(`wiki-mcp listening on :${config.port}`));
setInterval(() => store.purgeExpired(), 10 * 60_000).unref();
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => server.close(() => { close(); store.close(); process.exit(0); }));
}
