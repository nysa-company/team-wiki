import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ACCESS, cleanAccess, effective, levelOf } from '../src/access.ts';
import type { Access } from '../../shared/contract.ts';

const who = (email: string, groups: string[] = [], isAdmin = false) => ({ email, isAdmin, groups: new Set(groups) });
const a = (everyone: Access['everyone'], ...grants: Access['grants']): Access => ({ everyone, grants });

test('nearest access wins, else the default; highest of everyone, person and groups', () => {
  const cases: [Parameters<typeof levelOf>[0], ReturnType<typeof who>, string][] = [
    [[null, null], who('x@acme.test'), 'view'], // default: everyone views
    [[null], who('x@acme.test', ['editores']), 'edit'], // default: Editores edit
    [[null, a('none')], who('x@acme.test', ['editores']), 'none'], // parent restricted: the default no longer applies
    [[null, a('none', { type: 'user', id: 'x@acme.test', level: 'view' })], who('x@acme.test'), 'view'],
    [[a('view'), a('none')], who('y@acme.test'), 'view'], // a child may open up again (Notion)
    [[a('none'), a('full')], who('y@acme.test'), 'none'], // …or close down
    [[a('view', { type: 'group', id: 'g1', level: 'edit' }, { type: 'user', id: 'x@acme.test', level: 'full' })], who('x@acme.test', ['g1']), 'full'],
    [[a('edit', { type: 'user', id: 'x@acme.test', level: 'view' })], who('x@acme.test'), 'edit'], // a lower personal grant never lowers
    [[a('none')], who('boss@acme.test', [], true), 'full'], // admins always
  ];
  for (const [chain, w, want] of cases) assert.equal(levelOf(chain, DEFAULT_ACCESS, w), want, JSON.stringify(chain));
  assert.equal(effective([null, null], DEFAULT_ACCESS), DEFAULT_ACCESS);
});

test('cleanAccess validates, lowercases and dedupes', () => {
  assert.deepEqual(cleanAccess({ everyone: 'none', grants: [{ type: 'user', id: ' X@ACME.TEST ', level: 'view' }, { type: 'user', id: 'x@acme.test', level: 'edit' }] }),
    { everyone: 'none', grants: [{ type: 'user', id: 'x@acme.test', level: 'edit' }] });
  for (const bad of [null, {}, { everyone: 'admin', grants: [] }, { everyone: 'view', grants: [{ type: 'team', id: 'a', level: 'view' }] }, { everyone: 'view', grants: [{ type: 'user', id: '', level: 'view' }] }])
    assert.throws(() => cleanAccess(bad));
});
