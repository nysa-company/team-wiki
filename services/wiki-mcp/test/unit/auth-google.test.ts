import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleVerifier, GoogleIdentityError } from '../../src/auth/google.ts';
import { CLIENT_ID, makeGoogle } from './server-harness.ts';

const T0 = Date.UTC(2026, 11, 17, 12);
const setup = () => {
  const now = () => T0;
  const g = makeGoogle(now);
  const v = new GoogleVerifier({ clientId: CLIENT_ID, clientSecret: 's', allowedDomain: 'example.com', fetch: g.fetch, now });
  return { g, v };
};
const rejects = (v: GoogleVerifier, token: string, re: RegExp) =>
  assert.rejects(v.verify(token, { nonce: 'n1' }), (e) => e instanceof GoogleIdentityError && re.test(e.message));

test('good token verifies and returns sub + lowercase email', async () => {
  const { g, v } = setup();
  assert.deepEqual(await v.verify(g.mint({ nonce: 'n1', email: 'Ana@Example.com' }), { nonce: 'n1' }), { sub: 'sub-1', email: 'ana@example.com' });
});
test('wrong audience', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', aud: 'other' }), /aud/); });
test('wrong hd', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', hd: 'evil.com' }), /domain/); });
test('missing hd (consumer gmail)', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', hd: undefined, email: 'x@gmail.com' }), /domain/); });
test('hd ok but email on another domain', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', email: 'x@evil.com' }), /domain/); });
test('unverified email', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', email_verified: false }), /verified/); });
test('bad nonce', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'other' }), /nonce/); });
test('expired', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', exp: Math.floor(T0 / 1000) - 3600 }), /expired/); });
test('wrong issuer', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1', iss: 'https://evil.example' }), /iss/); });
test('bad signature (signed by another key)', async () => { const { g, v } = setup(); await rejects(v, g.mint({ nonce: 'n1' }, g.wrongKey), /signature/); });
test('JWKS is cached between verifications', async () => {
  const { g, v } = setup();
  await v.verify(g.mint({ nonce: 'n1' }), { nonce: 'n1' });
  await v.verify(g.mint({ nonce: 'n1' }), { nonce: 'n1' });
  assert.equal(g.jwksFetches(), 1);
});
