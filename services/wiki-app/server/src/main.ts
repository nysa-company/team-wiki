import pg from 'pg';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db/migrate.ts';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl });
pool.on('error', (e) => console.error('pg pool error:', e.message));
await migrate(pool, config.defaultLang);
const server = createApp({ config, pool }).listen(config.port, () => console.log(`wiki-app listening on :${config.port}`));
const stop = () => server.close(() => void pool.end().then(() => process.exit(0)));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
