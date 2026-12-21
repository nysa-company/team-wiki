import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { migrate } from '../src/db/migrate.ts';
import { en } from '../../shared/i18n/en.ts';
import { setup } from './helpers.ts';
import type { Ctx } from './helpers.ts';

let t: Ctx, adm: string, rd: string;
before(async () => { t = await setup(); adm = await t.login('admin@example.com'); rd = await t.login('reader@example.com'); });
after(() => t.close());
const put = (body: unknown, cookie = adm) => t.call('PUT', '/api/settings', { cookie, body });

describe('settings', () => {
  test('own names: set, merge, clear; unknown keys and non-admins refused', async () => {
    assert.deepEqual((await put({ labels: { Dueño: ' Responsable ', Vigente: 'Publicada' } })).body.labels, { Dueño: 'Responsable', Vigente: 'Publicada' });
    assert.deepEqual((await put({ labels: { Vigente: '' } })).body.labels, { Dueño: 'Responsable' });
    assert.deepEqual((await t.call('GET', '/api/me', { cookie: rd })).body.settings.labels, { Dueño: 'Responsable' });
    assert.equal((await put({ labels: { Otro: 'x' } })).status, 400);
    assert.equal((await put({ labels: { Dueño: 'x' } }, rd)).status, 403);
  });
  test('upgrade: home and archive found by their old titles, once; an existing group name stays', async () => {
    const mk = async (title: string) => (await t.call('POST', '/api/pages', { cookie: adm, body: { parentId: null, title } })).body.id;
    await mk('Primera'); const arch = await mk('99. Archivo'); const home = await mk('Portada de la wiki');
    await t.pool.query("delete from app_meta where key = 'settings'");
    await migrate(t.pool, 'en');
    const s = (await t.call('GET', '/api/me', { cookie: adm })).body;
    assert.deepEqual([s.homePageId, s.settings.homePageId, s.settings.archivePageId], [home, home, arch]);
    assert.equal((await t.call('GET', '/api/groups', { cookie: adm })).body.find((g: any) => g.id === 'editores').name, 'Editores');
    await put({ homePageId: null }); await migrate(t.pool, 'en');
    assert.equal((await put({})).body.homePageId, null);
  });
});

describe('language', () => {
  const msg = async (cookie: string) => (await t.call('GET', '/api/pages/nope', { cookie })).body.message;
  test('the person\'s cookie wins over the default, also at the same time; anything else is ignored', async () => {
    assert.deepEqual(await Promise.all([msg(rd), msg(`${rd}; kw_lang=en`), msg(`${rd}; kw_lang=xx`)]), ['Página no encontrada', 'Page not found', 'Página no encontrada']);
  });
  test('sign-in pages and new databases follow the language', async () => {
    assert.match((await t.call('GET', '/auth/logout', { cookie: 'kw_lang=en' })).body, /<html lang="en">[\s\S]*Acme Wiki[\s\S]*You are signed out/);
    const p = (await t.call('POST', '/api/pages', { cookie: adm, body: { parentId: null, title: 'x' } })).body;
    const d = (await t.call('POST', '/api/databases', { cookie: `${adm}; kw_lang=en`, body: { pageId: p.id } })).body;
    assert.deepEqual([d.columns[0].name, d.views[0].name], ['Name', 'Table']);
  });
  test('the dictionary has no unused text and keeps every {n}', () => {
    const dirs = ['../src', '../src/auth', '../../web/src', '../../shared'].map((d) => new URL(d + '/', import.meta.url));
    const code = dirs.flatMap((d) => readdirSync(d).filter((f) => /\.tsx?$/.test(f)).map((f) => readFileSync(new URL(f, d), 'utf8'))).join('\n').replace(/\\'/g, "'");
    assert.deepEqual(Object.keys(en).filter((k) => !code.includes(`'${k}'`)), []);
    for (const [k, v] of Object.entries(en)) assert.deepEqual((v.match(/\{\d\}/g) ?? []).sort(), (k.match(/\{\d\}/g) ?? []).sort(), k);
  });
});
