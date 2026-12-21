import { resolve } from 'node:path';
import { LANGS, isLang } from '../../shared/i18n.ts';
import type { Lang } from '../../shared/i18n.ts';

export interface Config {
  port: number;
  publicUrl: string; // no trailing slash
  origin: string; // origin of publicUrl: what the Origin header of writes must equal
  databaseUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  allowedDomain: string;
  orgName: string; // ORG_NAME: shown in the UI ("Wiki de Acme"); empty = just "Wiki"
  defaultLang: Lang; // DEFAULT_LANG: language until a person picks theirs (kw_lang cookie)
  denyEmails: Set<string>;
  sessionKey: string;
  adminEmails: Set<string>; // ADMIN_EMAILS: always admins, cannot be demoted from the app
  editorEmails: Set<string>; // EDITOR_EMAILS: extra fixed editors (backward compatible)
  editorAll: boolean; // EDITOR_EMAILS='*'
  mcpServiceToken: string | null; // MCP_SERVICE_TOKEN: enables Bearer service access
  authDevLogin: boolean;
  webDist: string;
}

const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const serverDir = resolve(import.meta.dirname, '..');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`missing env ${k}`);
    return v;
  };
  const authDevLogin = env.AUTH_DEV_LOGIN === 'true';
  if (authDevLogin && env.NODE_ENV === 'production') throw new Error('AUTH_DEV_LOGIN=true is not allowed when NODE_ENV=production');
  const sessionKey = need('SESSION_KEY');
  if (sessionKey.length < 32) throw new Error('SESSION_KEY must be at least 32 characters');
  const publicUrl = need('PUBLIC_URL').replace(/\/+$/, '');
  const editors = list(env.EDITOR_EMAILS);
  const g = (k: string) => (authDevLogin ? (env[k] ?? '') : need(k)); // Google is optional only with dev login
  const defaultLang = env.DEFAULT_LANG || 'en';
  if (!isLang(defaultLang)) throw new Error(`DEFAULT_LANG must be one of: ${Object.keys(LANGS).join(', ')}`);
  return {
    port: Number(env.PORT ?? 3100),
    publicUrl,
    origin: new URL(publicUrl).origin,
    databaseUrl: need('DATABASE_URL'),
    googleClientId: g('GOOGLE_CLIENT_ID'),
    googleClientSecret: g('GOOGLE_CLIENT_SECRET'),
    allowedDomain: need('ALLOWED_DOMAIN').toLowerCase(),
    orgName: env.ORG_NAME?.trim() ?? '',
    defaultLang,
    denyEmails: new Set(list(env.DENY_EMAILS)),
    sessionKey,
    adminEmails: new Set(list(env.ADMIN_EMAILS)),
    editorEmails: new Set(editors.filter((e) => e !== '*')),
    editorAll: editors.includes('*'),
    mcpServiceToken: env.MCP_SERVICE_TOKEN || null,
    authDevLogin,
    webDist: resolve(serverDir, env.WEB_DIST ?? '../web/dist'),
  };
}
