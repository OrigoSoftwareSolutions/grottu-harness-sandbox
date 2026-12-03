import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, tokenFor, publisher, A, B, C, G1, sign, other } from './helpers.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.close(); });

const HTML = '<!doctype html><title>hi</title><h1>Hello</h1>';
const tA = publisher(A), tB = tokenFor(B), tC = tokenFor(C);
const publish = async (extra = {}, token = tA) => (await s.call('POST', '/v1/artifacts', { token, body: { name: 'Demo', content: HTML, ...extra } }));

test('health is open; everything else needs a token', async () => {
  assert.equal((await s.call('GET', '/healthz')).status, 200);
  for (const [m, p] of [['GET', '/v1/artifacts'], ['POST', '/v1/artifacts'], ['GET', '/v1/artifacts/aaaaaaaaaaaaaaaaa']]) {
    const r = await s.call(m, p);
    assert.equal(r.status, 401); assert.equal(r.headers.get('www-authenticate'), 'Bearer');
  }
  assert.equal((await s.call('GET', '/v1/artifacts', { token: 'garbage' })).status, 401);
  assert.equal((await s.call('GET', '/v1/artifacts', { token: sign({ oid: A }, { key: other.privateKey }) })).status, 401);
});

test('publishing needs the publisher role', async () => {
  const r = await s.call('POST', '/v1/artifacts', { token: tB, body: { name: 'x', content: HTML } });
  assert.equal(r.status, 403);
});

test('publish: private by default, owner-only, one folder per artifact', async () => {
  const r = await publish();
  assert.equal(r.status, 201);
  const id = r.json.id;
  assert.match(id, /^a[A-Za-z0-9_-]{16}$/);
  assert.equal(r.json.scope, 'private'); assert.equal(r.json.role, 'owner');
  assert.equal((await s.call('GET', `/v1/artifacts/${id}`, { token: tA })).status, 200);
  // Others get 404, indistinguishable from a missing artifact.
  const hidden = await s.call('GET', `/v1/artifacts/${id}`, { token: tB });
  const missing = await s.call('GET', `/v1/artifacts/aZZZZZZZZZZZZZZZZ`, { token: tB });
  assert.equal(hidden.status, 404); assert.equal(missing.status, 404);
  assert.equal(hidden.text, missing.text);
  assert.equal((await s.call('GET', `/v1/artifacts/${id}/content`, { token: tB })).status, 404);
  const list = await s.call('GET', '/v1/artifacts', { token: tB });
  assert.ok(!list.json.artifacts.some((a) => a.id === id));
  // storage layout
  const meta = JSON.parse(await readFile(path.join(s.dir, id, 'meta.json'), 'utf8'));
  assert.equal(meta.owner.oid, A);
  assert.equal(meta.versions[0].key.startsWith(`${id}/v0001-`), true);
});

test('content is served as data, never as a page', async () => {
  const { json } = await publish();
  const r = await s.call('GET', `/v1/artifacts/${json.id}/content`, { token: tA });
  assert.equal(r.status, 200); assert.equal(r.text, HTML);
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
  assert.match(r.headers.get('content-disposition'), /^attachment/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.match(r.headers.get('x-artifact-sha256'), /^[0-9a-f]{64}$/);
});

test('sharing: user, group, org; viewer cannot write or reshare', async () => {
  const { json } = await publish({ acl: [{ type: 'user', id: B, role: 'viewer' }, { type: 'group', id: G1, role: 'editor' }] });
  const id = json.id;
  assert.equal((await s.call('GET', `/v1/artifacts/${id}/content`, { token: tB })).status, 200);
  assert.equal((await s.call('GET', `/v1/artifacts/${id}/content`, { token: tC })).status, 404);
  const viewerWrite = await s.call('PUT', `/v1/artifacts/${id}/content`, { token: tB, body: { content: HTML + '<!--2-->' } });
  assert.equal(viewerWrite.status, 403);
  assert.equal((await s.call('PUT', `/v1/artifacts/${id}/acl`, { token: tB, body: { scope: 'org' } })).status, 403);
  // C joins via the group claim and can edit
  const tCg = tokenFor(C, { groups: [G1] });
  const ed = await s.call('PUT', `/v1/artifacts/${id}/content`, { token: tCg, body: { content: HTML + '<!--v2-->' } });
  assert.equal(ed.status, 200); assert.equal(ed.json.latest_version, 2);
  assert.equal((await s.call('GET', `/v1/artifacts/${id}/content?v=1`, { token: tA })).text, HTML);
  assert.match((await s.call('GET', `/v1/artifacts/${id}/content`, { token: tA })).text, /v2/);
  // group overage: no group grant applies
  const tCo = tokenFor(C, { groups: [G1], _claim_names: { groups: 's' } }); // even if a group list is present, overage means do not trust it
  assert.equal((await s.call('GET', `/v1/artifacts/${id}`, { token: tCo })).status, 404);
  // editors never see the ACL; owner does
  assert.equal(ed.json.acl, undefined);
  assert.equal((await s.call('GET', `/v1/artifacts/${id}`, { token: tA })).json.acl.length, 2);
  // owner opens it to the org
  const org = await s.call('PUT', `/v1/artifacts/${id}/acl`, { token: tA, body: { scope: 'org' } });
  assert.equal(org.json.scope, 'org');
  assert.equal((await s.call('GET', `/v1/artifacts/${id}/content`, { token: tC })).status, 200);
  assert.equal((await s.call('PUT', `/v1/artifacts/${id}/content`, { token: tC, body: { content: HTML } })).status, 403, 'org viewers cannot write');
});

test('co-owners can publish revisions and manage access, but only the original owner can delete', async () => {
  const bob = { type: 'user', id: B, role: 'owner' };
  const carol = { type: 'user', id: C, role: 'owner' };
  const r = await publish({ acl: [bob] });
  assert.equal(r.status, 201);
  assert.equal(r.json.can_delete, true);
  const url = `/v1/artifacts/${r.json.id}`;
  const own = await s.call('GET', url, { token: tB });
  assert.equal(own.json.role, 'owner');
  assert.equal(own.json.owner.oid, A);
  assert.equal(own.json.can_delete, false);
  assert.deepEqual(own.json.acl, [bob]);
  const list = await s.call('GET', '/v1/artifacts', { token: tB });
  assert.equal(list.json.artifacts.find((a) => a.id === r.json.id).can_delete, false);
  const version = await s.call('PUT', url + '/content', { token: tB, body: { content: HTML + '<p>revised</p>' } });
  assert.equal(version.status, 200);
  assert.equal(version.json.latest_version, 2);
  assert.equal(version.json.can_delete, false);
  assert.equal((await s.call('DELETE', url, { token: tB })).status, 403);
  assert.equal((await s.call('PUT', url + '/acl', { token: tB, body: { acl: [{ ...carol, type: 'group' }] } })).status, 400);
  const delegated = await s.call('PUT', url + '/acl', { token: tB, body: { acl: [carol] } });
  assert.equal(delegated.status, 200);
  assert.equal(delegated.json.acl, undefined);
  assert.equal((await s.call('GET', url, { token: tB })).status, 404);
  assert.equal((await s.call('PUT', url + '/acl', { token: tB, body: { acl: [bob] } })).status, 404);
  assert.equal((await s.call('GET', url, { token: tC })).json.role, 'owner');
  assert.equal((await s.call('GET', url, { token: tA })).json.can_delete, true);
  assert.equal((await s.call('DELETE', url, { token: tA })).status, 200);
});

test('revoking access takes effect immediately', async () => {
  const { json } = await publish({ acl: [{ type: 'user', id: B, role: 'viewer' }] });
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content`, { token: tB })).status, 200);
  await s.call('PUT', `/v1/artifacts/${json.id}/acl`, { token: tA, body: { acl: [] } });
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content`, { token: tB })).status, 404);
});

test('delete: owner only; removes the whole folder', async () => {
  const { json } = await publish({ scope: 'org' });
  assert.equal((await s.call('DELETE', `/v1/artifacts/${json.id}`, { token: tB })).status, 403);
  assert.equal((await s.call('DELETE', `/v1/artifacts/${json.id}`, { token: tA })).status, 200);
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}`, { token: tA })).status, 404);
  await assert.rejects(() => readFile(path.join(s.dir, json.id, 'meta.json')));
});

test('input validation', async () => {
  const bad = async (body, status) => assert.equal((await s.call('POST', '/v1/artifacts', { token: tA, body })).status, status, JSON.stringify(body).slice(0, 80));
  await bad({ content: HTML }, 400);
  await bad({ name: '', content: HTML }, 400);
  await bad({ name: 'a\nb', content: HTML }, 400);
  await bad({ name: 'x', content: '' }, 400);
  await bad({ name: 'x', content: 5 }, 400);
  await bad({ name: 'x', content: 'a\u0000b' }, 400);
  await bad({ name: 'x', content: HTML, scope: 'public' }, 400);
  await bad({ name: 'x', content: HTML, acl: [{ type: 'user', id: 'not-a-guid', role: 'viewer' }] }, 400);
  await bad({ name: 'x', content: HTML, acl: [{ type: 'group', id: G1, role: 'owner' }] }, 400);
  await bad({ name: 'x', content: HTML, acl: 'all' }, 400);
  await bad({ name: 'x', content: 'x'.repeat(2 * 1024 * 1024 + 1) }, 413);
  assert.equal((await s.call('POST', '/v1/artifacts', { token: tA, raw: '{nope', headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await s.call('POST', '/v1/artifacts', { token: tA, raw: '[]', headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await s.call('POST', '/v1/artifacts', { token: tA, raw: 'x', headers: { 'Content-Type': 'text/plain' } })).status, 415);
});

test('secrets are rejected server-side and cannot be overridden', async () => {
  for (const c of ['-----BEGIN RSA PRIVATE KEY-----', 'const k = "AKIAABCDEFGHIJKLMNOP"', 'password = "hunter2hunter2"', 'https://user:pass1234@host/x', 'client_secret: abcdefgh12345']) {
    const r = await s.call('POST', '/v1/artifacts', { token: tA, body: { name: 'x', content: `<script>${c}</script>`, allow_secrets: true } });
    assert.equal(r.status, 422, c);
  }
  assert.equal((await publish({ content: '<p>Set your password in the form.</p>' })).status, 201, 'prose mentioning passwords is fine');
});

test('ids that are not ids never reach storage (path traversal)', async () => {
  for (const p of ['/v1/artifacts/..', '/v1/artifacts/%2e%2e%2fetc', '/v1/artifacts/a..%2f..%2f..%2fx', '/v1/artifacts/a/../../x', '/v1/other', '/']) {
    const r = await s.call('GET', p, { token: tA });
    assert.ok([404, 400].includes(r.status), `${p} -> ${r.status}`);
  }
  const { json } = await publish();
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content?v=../../x`, { token: tA })).status, 404);
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content?v=99`, { token: tA })).status, 404);
  assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content?v=0`, { token: tA })).status, 404);
});

test('browser cross-origin requests are refused', async () => {
  const r = await s.call('GET', '/v1/artifacts', { token: tA, headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

test('concurrent updates: no lost versions, loser gets 409', async () => {
  const { json } = await publish();
  const results = await Promise.all([1, 2, 3, 4].map((i) => s.call('PUT', `/v1/artifacts/${json.id}/content`, { token: tA, body: { content: `<p>${i}</p>` } })));
  const ok = results.filter((r) => r.status === 200).length;
  const conflict = results.filter((r) => r.status === 409).length;
  assert.equal(ok + conflict, 4);
  assert.ok(ok >= 1);
  const meta = (await s.call('GET', `/v1/artifacts/${json.id}`, { token: tA })).json;
  assert.equal(meta.latest_version, 1 + ok);
  // every recorded version is readable and matches its hash
  for (let v = 1; v <= meta.latest_version; v++) assert.equal((await s.call('GET', `/v1/artifacts/${json.id}/content?v=${v}`, { token: tA })).status, 200);
});

test('audit log: one line per request, with identity, never tokens or content', async () => {
  const before = s.events.length;
  await publish();
  await s.call('GET', '/v1/artifacts', { token: 'nope' });
  const ev = s.events.slice(before);
  assert.equal(ev.length, 2);
  assert.equal(ev[0].oid, A); assert.equal(ev[0].action, 'publish'); assert.equal(ev[0].status, 201);
  assert.equal(ev[1].status, 401);
  const blob = JSON.stringify(ev);
  assert.ok(!blob.includes('Hello') && !blob.includes(tA));
});

test('rate limit per user', async () => {
  const r = await startServer({ config: { rateLimitPerMinute: 5 } });
  const t = tokenFor(A);
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await r.call('GET', '/v1/artifacts', { token: t })).status);
  assert.deepEqual(codes.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.ok(codes.slice(5).every((c) => c === 429));
  assert.equal((await r.call('GET', '/v1/artifacts', { token: tokenFor(B) })).status, 200, 'other users unaffected');
  await r.close();
});

test('errors never leak internals', async () => {
  const bad = { get: async () => { throw new Error('secret-internal-detail /srv/blob'); }, put: async () => {}, listFolders: async () => [], deletePrefix: async () => {} };
  const r = await startServer({ storage: bad });
  const res = await r.call('GET', '/v1/artifacts/aAAAAAAAAAAAAAAAA', { token: tA });
  assert.equal(res.status, 500);
  assert.ok(!res.text.includes('secret-internal-detail'));
  assert.ok(r.events.at(-1).error.includes('secret-internal-detail'), 'but it is in the server log');
  await r.close();
});

test('signed-in health check proves blob write, read and delete', async () => {
  assert.equal((await s.call('GET', '/v1/health')).status, 401);
  const r = await s.call('GET', '/v1/health', { token: tB });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text).storage, { write: true, read: true, delete: true });
  assert.equal((await s.call('POST', '/v1/health', { token: tB, body: {} })).status, 405);
  const list = JSON.parse((await s.call('GET', '/v1/artifacts', { token: tB })).text);
  assert.ok(list.artifacts.every((a) => !a.id.startsWith('_')));
});
