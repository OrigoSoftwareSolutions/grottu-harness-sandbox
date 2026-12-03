import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { startDevServer, DEV_USERS, DEV_GROUPS } from '../src/dev-server.js';

let s, dir;
before(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'dev-')); s = await startDevServer({ dataDir: dir }); });
after(async () => { await s.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });

const j = async (method, p, { token, body, headers } = {}) => {
  const r = await fetch(s.url + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null), headers: r.headers };
};
const login = async (who) => (await j('POST', '/dev/token', { body: { user: who } })).json.access_token;

test('listens on loopback only', () => { assert.equal(s.server.address().address, '127.0.0.1'); });

test('dev tokens pass the real verifier; unknown user and browsers are refused', async () => {
  const t = await login('alice');
  assert.equal((await j('GET', '/v1/artifacts', { token: t })).status, 200);
  assert.equal((await j('POST', '/dev/token', { body: { user: 'nobody' } })).status, 404);
  assert.equal((await j('POST', '/dev/token', { body: { user: 'alice' }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await j('GET', '/v1/artifacts', { token: t.slice(0, -4) + 'AAAA' })).status, 401);
});

test('end to end: Alice publishes, shares with the Hardware group, DevOps cannot see it', async () => {
  const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(login));
  const pub = await j('POST', '/v1/artifacts', { token: alice, body: { name: 'Board rev C', content: '<h1>Rev C</h1>' } });
  assert.equal(pub.status, 201);
  const id = pub.json.id;
  assert.equal((await j('GET', `/v1/artifacts/${id}`, { token: bob })).status, 404);
  const hw = DEV_GROUPS[0].oid;
  assert.equal((await j('PUT', `/v1/artifacts/${id}/acl`, { token: alice, body: { acl: [{ type: 'group', id: hw, role: 'viewer' }] } })).status, 200);
  assert.equal((await j('GET', `/v1/artifacts/${id}`, { token: bob })).status, 200, 'Bob is in Hardware');
  assert.equal((await j('GET', `/v1/artifacts/${id}`, { token: carol })).status, 404, 'Carol is in DevOps');
  assert.equal((await j('POST', '/v1/artifacts', { token: bob, body: { name: 'x', content: '<p>' } })).status, 403, 'Bob is not a publisher');
});

test('directory search finds people and groups', async () => {
  const r = await j('GET', '/dev/directory?q=dev');
  assert.deepEqual(r.json.results.filter((x) => x.type === 'group').map((x) => x.name), ['DevOps department']);
  assert.equal((await j('GET', '/dev/directory?q=')).json.results.length, DEV_USERS.length + DEV_GROUPS.length);
});

test('signing key persists across restarts so saved tokens keep working', async () => {
  const t = await login('alice');
  const s2 = await startDevServer({ dataDir: dir });
  const r = await fetch(s2.url + '/v1/artifacts', { headers: { Authorization: `Bearer ${t}` } });
  assert.equal(r.status, 200);
  await s2.close();
});

test('production entry point contains no dev code', async () => {
  const prod = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(!/dev-server|DEV_|mint|\/dev\//.test(prod));
  for (const f of ['app.js', 'auth.js', 'config.js', 'storage.js']) {
    assert.ok(!/dev-server|DEV_USERS|\/dev\/token/.test(await readFile(new URL(`../src/${f}`, import.meta.url), 'utf8')), f);
  }
});
