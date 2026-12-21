import type { Store } from '../db/store.ts';
import { WikiAppBackend } from '../wikiapp/backend.ts';
import { wikiAppFromEnv } from '../wikiapp/env.ts';
import { createFakeBackend } from './fake-backend.ts';
import type { WikiBackend } from './tools.ts';

/** WIKI_APP_URL + WIKI_APP_TOKEN -> wiki-app; else the in-memory stub (tests/local only). */
export function selectBackend(env: Record<string, string | undefined>, store: Store): { kind: 'wikiapp' | 'stub'; backend: WikiBackend; close(): void } {
  const app = wikiAppFromEnv(env);
  if (app) return { kind: 'wikiapp', backend: new WikiAppBackend({ url: app.url, token: app.token, store }), close() {} };
  return { kind: 'stub', backend: createFakeBackend(), close() {} };
}
