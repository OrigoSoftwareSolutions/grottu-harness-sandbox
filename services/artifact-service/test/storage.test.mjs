import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createFsStorage, createAzureBlobStorage, createManagedIdentityTokenProvider, parseFolderListing, parseBlobNames, ConflictError } from '../src/storage.js';
import { loadConfig } from '../src/config.js';

test('fs storage: preconditions and unsafe keys', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fs-'));
  const s = createFsStorage(dir);
  const a = await s.put('x1/meta.json', Buffer.from('1'), { ifNoneMatch: '*' });
  await assert.rejects(() => s.put('x1/meta.json', Buffer.from('2'), { ifNoneMatch: '*' }), ConflictError);
  await assert.rejects(() => s.put('x1/meta.json', Buffer.from('2'), { ifMatch: '"nope"' }), ConflictError);
  await s.put('x1/meta.json', Buffer.from('3'), { ifMatch: a.etag });
  assert.equal((await s.get('x1/meta.json')).data.toString(), '3');
  assert.equal(await s.get('x1/missing'), null);
  for (const k of ['../x', 'a/../b', '/abs', 'a//b', 'a/./b', '', 'a b/c', 'a/b\\c']) await assert.rejects(() => s.get(k), /unsafe/, k);
  assert.deepEqual(await s.listFolders(), ['x1']);
  await s.deletePrefix('x1');
  assert.deepEqual(await s.listFolders(), []);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

test('azure XML parsing', () => {
  const xml = '<EnumerationResults><Blobs><BlobPrefix><Name>a1/</Name></BlobPrefix><BlobPrefix><Name>a2/</Name></BlobPrefix></Blobs><NextMarker>m1</NextMarker></EnumerationResults>';
  assert.deepEqual(parseFolderListing(xml), { prefixes: ['a1', 'a2'], next: 'm1' });
  assert.deepEqual(parseBlobNames('<Blobs><Blob><Name>a1/meta.json</Name><Properties/></Blob><Blob><Name>a1/v1/index.html</Name></Blob></Blobs><NextMarker /></EnumerationResults>'), { names: ['a1/meta.json', 'a1/v1/index.html'], next: null });
});

// A tiny in-memory fake of the blob REST surface the adapter uses.
function fakeBlob() {
  const blobs = new Map(); const log = [];
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    log.push({ method: req.method, url: req.url, auth: req.headers.authorization, ver: req.headers['x-ms-version'], bt: req.headers['x-ms-blob-type'] });
    const key = decodeURIComponent(u.pathname.replace(/^\/artifacts\/?/, ''));
    if (req.method === 'GET' && u.searchParams.get('comp') === 'list') {
      const prefix = u.searchParams.get('prefix') || '';
      const delim = u.searchParams.get('delimiter');
      const marker = u.searchParams.get('marker');
      const names = [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort();
      let body;
      if (delim) {
        const folders = [...new Set(names.map((n) => n.slice(prefix.length).split('/')[0] + '/'))];
        const page = marker ? folders.slice(1) : folders.slice(0, 1);
        body = `<EnumerationResults><Blobs>${page.map((f) => `<BlobPrefix><Name>${f}</Name></BlobPrefix>`).join('')}</Blobs>${!marker && folders.length > 1 ? '<NextMarker>p2</NextMarker>' : '<NextMarker />'}</EnumerationResults>`;
      } else body = `<EnumerationResults><Blobs>${names.map((n) => `<Blob><Name>${n}</Name></Blob>`).join('')}</Blobs><NextMarker /></EnumerationResults>`;
      res.writeHead(200); return res.end(body);
    }
    const chunks = []; for await (const c of req) chunks.push(c);
    const cur = blobs.get(key);
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && cur) { res.writeHead(409); return res.end(); }
      if (req.headers['if-match'] && (!cur || cur.etag !== req.headers['if-match'])) { res.writeHead(412); return res.end(); }
      const etag = `"e${log.length}"`; blobs.set(key, { data: Buffer.concat(chunks), etag });
      res.writeHead(201, { ETag: etag }); return res.end();
    }
    if (req.method === 'GET') { if (!cur) { res.writeHead(404); return res.end(); } res.writeHead(200, { ETag: cur.etag }); return res.end(cur.data); }
    if (req.method === 'DELETE') { blobs.delete(key); res.writeHead(202); return res.end(); }
    res.writeHead(405); res.end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, blobs, log, endpoint: `http://127.0.0.1:${srv.address().port}` })));
}

test('azure adapter against a fake blob endpoint', async () => {
  const f = await fakeBlob();
  const s = createAzureBlobStorage({ account: 'acct1', container: 'artifacts', endpoint: f.endpoint, getToken: async () => 'TOK' });
  const p = await s.put('a1/meta.json', Buffer.from('{}'), { ifNoneMatch: '*' });
  assert.ok(p.etag);
  await assert.rejects(() => s.put('a1/meta.json', Buffer.from('x'), { ifNoneMatch: '*' }), ConflictError);
  await assert.rejects(() => s.put('a1/meta.json', Buffer.from('x'), { ifMatch: '"stale"' }), ConflictError);
  await s.put('a1/meta.json', Buffer.from('{"v":2}'), { ifMatch: p.etag });
  await s.put('a2/meta.json', Buffer.from('{}'));
  await s.put('a1/v0001-ab/index.html', Buffer.from('<p>'));
  assert.equal((await s.get('a1/meta.json')).data.toString(), '{"v":2}');
  assert.equal(await s.get('a1/nope'), null);
  assert.deepEqual((await s.listFolders()).sort(), ['a1', 'a2'], 'follows NextMarker pagination');
  await s.deletePrefix('a1');
  assert.equal(await s.get('a1/meta.json'), null);
  assert.ok(await s.get('a2/meta.json'), 'sibling folder untouched');
  assert.ok(f.log.every((l) => l.auth === 'Bearer TOK' && l.ver));
  assert.ok(f.log.filter((l) => l.method === 'PUT').every((l) => l.bt === 'BlockBlob'));
  await assert.rejects(() => s.get('../x'), /unsafe/);
  f.srv.close();
});

test('azure adapter validates names and managed-identity provider caches', async () => {
  assert.throws(() => createAzureBlobStorage({ account: 'Bad_Name', container: 'artifacts', getToken() {} }));
  assert.throws(() => createAzureBlobStorage({ account: 'acct1', container: 'x/../y', getToken() {} }));
  let calls = 0; let t = 0;
  const get = createManagedIdentityTokenProvider({ clientId: 'c', now: () => t, fetchImpl: async (u, o) => { calls++; assert.equal(o.headers.Metadata, 'true'); assert.match(u, /client_id=c/); assert.match(u, /resource=https%3A%2F%2Fstorage\.azure\.com%2F/); return { ok: true, json: async () => ({ access_token: 'T', expires_on: String(3600) }) }; } });
  assert.equal(await get(), 'T'); assert.equal(await get(), 'T'); assert.equal(calls, 1);
  t = 3500 * 1000; await get(); assert.equal(calls, 2);
});

test('config refuses to start when incomplete or malformed', () => {
  assert.throws(() => loadConfig({}), /ENTRA_TENANT_ID is required[\s\S]*ENTRA_API_CLIENT_ID/);
  assert.throws(() => loadConfig({ ENTRA_TENANT_ID: 'nope', ENTRA_API_CLIENT_ID: 'x', AZURE_STORAGE_ACCOUNT: 'a1b' }), /GUID/);
  assert.throws(() => loadConfig({ ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111', ENTRA_API_CLIENT_ID: '22222222-2222-2222-2222-222222222222', STORAGE: 'azure' }), /AZURE_STORAGE_ACCOUNT/);
  assert.throws(() => loadConfig({ ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111', ENTRA_API_CLIENT_ID: '22222222-2222-2222-2222-222222222222', STORAGE: 'fs', FS_ROOT: '/x', PORT: '99999' }), /PORT/);
  const c = loadConfig({ ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111', ENTRA_API_CLIENT_ID: '22222222-2222-2222-2222-222222222222', AZURE_STORAGE_ACCOUNT: 'acct1' });
  assert.equal(c.bind, '127.0.0.1'); assert.equal(c.storage.container, 'artifacts');
  assert.deepEqual(c.audiences, ['22222222-2222-2222-2222-222222222222', 'api://22222222-2222-2222-2222-222222222222']);
});
