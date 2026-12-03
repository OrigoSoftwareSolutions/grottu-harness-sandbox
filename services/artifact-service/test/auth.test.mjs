import test from 'node:test';
import assert from 'node:assert/strict';
import { sign, tokenFor, verifier, A, other, TENANT } from './helpers.mjs';
import { createJwksKeyResolver } from '../src/auth.js';
import { generateKeyPairSync } from 'node:crypto';

const verify = verifier();
const bad = async (token, re) => { await assert.rejects(() => verify(token), re); };

test('accepts a good token and normalises claims', async () => {
  const p = await verify(tokenFor(A.toUpperCase(), { groups: ['99999999-9999-9999-9999-999999999991', 'not-a-guid'] }));
  assert.equal(p.oid, A);
  assert.deepEqual(p.groups, ['99999999-9999-9999-9999-999999999991']);
  assert.equal(p.groupsOverage, false);
});
test('alg none is rejected', async () => bad(sign({ oid: A }, { alg: 'none' }), /algorithm/));
test('HS256 confusion is rejected', async () => bad(sign({ oid: A }, { alg: 'HS256' }), /algorithm/));
test('token signed by a different key is rejected', async () => bad(sign({ oid: A }, { key: other.privateKey }), /signature/));
test('tampered payload is rejected', async () => {
  const [h, , s] = tokenFor(A).split('.');
  const p = Buffer.from(JSON.stringify({ oid: A, iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, aud: 'x', exp: 9e9, ver: '2.0', scp: 'artifacts.access' })).toString('base64url');
  await bad(`${h}.${p}.${s}`, /signature/);
});
test('expired token is rejected', async () => bad(tokenFor(A, { exp: Math.floor(Date.now() / 1000) - 600 }), /expired/));
test('not-yet-valid token is rejected', async () => bad(tokenFor(A, { nbf: Math.floor(Date.now() / 1000) + 600 }), /not yet/));
test('wrong tenant / issuer / audience / version are rejected', async () => {
  await bad(tokenFor(A, { tid: '33333333-3333-3333-3333-333333333333' }), /tenant/);
  await bad(tokenFor(A, { iss: 'https://sts.windows.net/x/' }), /issuer/);
  await bad(tokenFor(A, { aud: '00000003-0000-0000-c000-000000000000' }), /audience/);
  await bad(tokenFor(A, { ver: '1.0' }), /version/);
});
test('Graph-audience token (the old client bug) is rejected', async () => bad(tokenFor(A, { aud: 'https://graph.microsoft.com' }), /audience/));
test('missing scope, or app-only token without scp, is rejected', async () => {
  await bad(tokenFor(A, { scp: 'User.Read' }), /scope/);
  await bad(tokenFor(A, { scp: undefined, roles: ['Artifact.Publisher'] }), /scope/);
});
test('missing or non-guid oid is rejected', async () => {
  await bad(tokenFor(A, { oid: undefined }), /object id/);
  await bad(tokenFor(A, { oid: '../../etc' }), /object id/);
});
test('garbage is rejected', async () => {
  for (const t of ['', 'a.b', 'a.b.c.d', '....', 'x'.repeat(20000)]) await assert.rejects(() => verify(t));
});
test('group overage is flagged, not guessed', async () => {
  const p = await verify(tokenFor(A, { _claim_names: { groups: 'src1' } }));
  assert.equal(p.groupsOverage, true);
  assert.deepEqual(p.groups, []);
});
test('jwks resolver: caches, limits refetch for unknown kids, fails closed', async () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k9' };
  let calls = 0; let t = 1_000_000;
  const r = createJwksKeyResolver({ tenantId: TENANT, now: () => t, fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ keys: [jwk] }) }; } });
  await r('k9'); await r('k9');
  assert.equal(calls, 1);
  for (let i = 0; i < 20; i++) await assert.rejects(() => r('forged' + i), /unknown signing key/);
  assert.equal(calls, 1, 'forged kids must not trigger fetch storms');
  t += 6 * 60 * 1000;
  await assert.rejects(() => r('forged-later'));
  assert.equal(calls, 2);
  const down = createJwksKeyResolver({ tenantId: TENANT, fetchImpl: async () => ({ ok: false, status: 500 }) });
  await assert.rejects(() => down('k9'), /unknown signing key/);
});
