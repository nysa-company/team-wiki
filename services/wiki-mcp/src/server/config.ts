import { tr } from '../i18n.ts';
import { wikiAppFromEnv, type WikiAppEnv } from '../wikiapp/env.ts';

export interface Config {
  baseUrl: string; // no trailing slash
  port: number;
  googleClientId: string;
  googleClientSecret: string;
  allowedDomain: string;
  wikiName: string; // from ORG_NAME: "Acme wiki", or just "wiki"
  denyEmails: Set<string>;
  adminEmails: Set<string>;
  dataDir: string;
  writesEnabled: boolean; // read at call time so it can be flipped in tests
  writesPerHour: number; // per person; stops a runaway agent
  allowedHosts: string[];
  /** wiki-app mode: permanent redirects of old viewer/AFFiNE links to wiki-app (on /leer and on `redirectHosts`) */
  wikiApp?: WikiAppEnv;
}

const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`missing env ${k}`);
    return v;
  };
  const wikiApp = wikiAppFromEnv(env);
  const writesPerHour = Number(env.WRITES_PER_HOUR || 1000);
  if (!Number.isInteger(writesPerHour) || writesPerHour < 1) throw new Error('WRITES_PER_HOUR must be a whole number above 0'); // NaN would mean no limit
  const baseUrl = need('BASE_URL').replace(/\/+$/, '');
  return {
    baseUrl,
    port: Number(env.PORT ?? 3000),
    googleClientId: need('GOOGLE_CLIENT_ID'),
    googleClientSecret: need('GOOGLE_CLIENT_SECRET'),
    allowedDomain: need('ALLOWED_DOMAIN').toLowerCase(),
    wikiName: env.ORG_NAME?.trim() ? tr('wiki de {0}', env.ORG_NAME.trim()) : 'wiki',
    denyEmails: new Set(list(env.DENY_EMAILS)),
    adminEmails: new Set(list(env.ADMIN_EMAILS)),
    dataDir: need('DATA_DIR'),
    writesEnabled: env.WRITES_ENABLED === 'true', // default OFF: phase 1 is read-only
    writesPerHour,
    allowedHosts: list(env.ALLOWED_HOSTS).length ? list(env.ALLOWED_HOSTS) : [new URL(baseUrl).hostname],
    wikiApp,
  };
}
