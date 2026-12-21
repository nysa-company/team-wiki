import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const env = { ALLOWED_DOMAIN: 'example.com', PUBLIC_URL: 'https://x.test/', DATABASE_URL: 'postgres://u@h/d', GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', SESSION_KEY: 's'.repeat(32) };

test('defaults and parsing', () => {
  const c = loadConfig({ ...env, EDITOR_EMAILS: 'A@example.com, b@example.com' });
  assert.deepEqual([c.port, c.publicUrl, c.origin, c.allowedDomain, c.editorAll, [...c.editorEmails]], [3100, 'https://x.test', 'https://x.test', 'example.com', false, ['a@example.com', 'b@example.com']]);
  assert.equal(loadConfig({ ...env }).editorEmails.size, 0); // default: nobody can write
  assert.equal(loadConfig({ ...env, EDITOR_EMAILS: '*' }).editorAll, true);
  assert.deepEqual([c.orgName, loadConfig({ ...env, ORG_NAME: ' Acme ' }).orgName], ['', 'Acme']);
  assert.throws(() => loadConfig({ ...env, ALLOWED_DOMAIN: '' }), /ALLOWED_DOMAIN/);
  assert.deepEqual([c.defaultLang, loadConfig({ ...env, DEFAULT_LANG: 'es' }).defaultLang], ['en', 'es']);
  assert.throws(() => loadConfig({ ...env, DEFAULT_LANG: 'xx' }), /DEFAULT_LANG/);
  assert.match(c.webDist, /wiki-app\/web\/dist$/);
});
test('admins, extra editors and the service token', () => {
  const c = loadConfig({ ...env, ADMIN_EMAILS: 'Boss@example.com,x@example.com', MCP_SERVICE_TOKEN: 'tok' });
  assert.deepEqual([[...c.adminEmails], c.mcpServiceToken], [['boss@example.com', 'x@example.com'], 'tok']);
  const d = loadConfig({ ...env });
  assert.deepEqual([d.adminEmails.size, d.mcpServiceToken], [0, null]);
});
test('refuses weak session key and dev login in production', () => {
  assert.throws(() => loadConfig({ ...env, SESSION_KEY: 'short' }));
  assert.throws(() => loadConfig({ ...env, AUTH_DEV_LOGIN: 'true', NODE_ENV: 'production' }), /AUTH_DEV_LOGIN/);
  assert.equal(loadConfig({ ...env, AUTH_DEV_LOGIN: 'true' }).authDevLogin, true);
});
