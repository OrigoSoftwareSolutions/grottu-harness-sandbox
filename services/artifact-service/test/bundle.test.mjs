import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startServer, publisher, tokenFor, A, B, C } from './helpers.mjs';

let server;
before(async () => { server = await startServer(); });
after(async () => { await server.close(); });

const base = '/v1/artifacts';
const owner = publisher(A);
const viewer = tokenFor(B);
const excluded = tokenFor(C);
const entry = (html = '<h1>Demo</h1>') => ({ path: 'index.html', data: Buffer.from(html).toString('base64') });
const file = (path, text = 'data') => ({ path, data: Buffer.from(text).toString('base64') });
const publish = (body) => server.call('POST', base, { token: owner, body: { name: 'Folder test', ...body } });
const read = (id, sub, token = owner, version) => server.call('GET', `${base}/${id}/${sub}${version === undefined ? '' : `?v=${version}`}`, { token });
const update = (id, body, token = owner) => server.call('PUT', `${base}/${id}/content`, { token, body });
const viewerAcl = [{ type: 'user', id: B, role: 'viewer' }];
const canonicalHash = (files) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

test('bundle preserves binary bytes and filename case in separate blobs; hash is canonical', async () => {
  const bytes = Buffer.from([0, 128, 251, 255]);
  const assets = [file('Script/Z.js', '// script'), file('Script/_style.css', 'body {}'), file('Script/a.bin', bytes)];
  const expected = [...assets, entry()]; // uppercase before underscore before lowercase, independent of locale
  const uploaded = [entry(), { data: assets[2].data, path: assets[2].path }, assets[1], assets[0]];
  const res = await publish({ files: uploaded, acl: viewerAcl });
  assert.equal(res.status, 201, res.text);
  const { id } = res.json;
  const bundle = await read(id, 'bundle', viewer);
  assert.equal(bundle.status, 200, bundle.text);
  assert.match(bundle.headers.get('content-type'), /^application\/json/);
  assert.equal(bundle.headers.get('cache-control'), 'no-store');
  assert.deepEqual(bundle.json, { files: expected, version: 1, sha256: canonicalHash(expected), role: 'viewer' });
  assert.ok(bundle.json.files.every((item) => Object.keys(item).join(',') === 'path,data'));
  assert.equal((await read(id, 'content', viewer)).status, 415);
  const dir = path.join(server.dir, id);
  const prefix = (await readdir(dir)).find((name) => name.startsWith('v0001-'));
  assert.ok(prefix);
  assert.deepEqual(await readFile(path.join(dir, prefix, 'Script/a.bin')), bytes);
  assert.equal(await readFile(path.join(dir, prefix, 'index.html'), 'utf8'), '<h1>Demo</h1>');
});

test('downloads obey ACLs before disclosing format; viewers cannot replace a bundle', async () => {
  const { json: { id } } = await publish({ files: [entry()], acl: viewerAcl });
  assert.equal((await read(id, 'bundle', null)).status, 401);
  assert.equal((await read(id, 'bundle', excluded)).status, 404);
  assert.equal((await read(id, 'content', excluded)).status, 404);
  assert.equal((await update(id, { files: [entry('not an editor')] }, viewer)).status, 403);
  assert.equal((await server.call('PUT', `${base}/${id}/acl`, { token: owner, body: { acl: [] } })).status, 200);
  assert.equal((await read(id, 'bundle', viewer)).status, 404);
});

test('legacy and folder versions can coexist and are fetched by the correct endpoint', async () => {
  const first = '<p>legacy HTML</p>';
  const { json: { id } } = await publish({ content: first, acl: [{ ...viewerAcl[0], role: 'editor' }] });
  const v1 = await read(id, 'content');
  assert.equal(v1.status, 200);
  assert.equal(v1.text, first);
  assert.equal(v1.headers.get('x-artifact-sha256'), createHash('sha256').update(first).digest('hex'));
  assert.equal((await read(id, 'bundle')).status, 415);
  const folder = [entry('<p>folder HTML</p>')];
  const edited = await update(id, { files: folder }, viewer);
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.latest_version, 2);
  const archived = await read(id, 'content', owner, 1);
  assert.equal(archived.status, 200);
  assert.equal(archived.text, first);
  assert.equal((await read(id, 'bundle', owner, 1)).status, 415);
  assert.equal((await read(id, 'content')).status, 415);
  assert.deepEqual((await read(id, 'bundle', viewer)).json, { files: folder, version: 2, sha256: canonicalHash(folder), role: 'editor' });
  assert.equal((await update(id, { content: '<p>legacy again</p>' })).status, 200);
  assert.equal((await read(id, 'bundle')).status, 415);
  assert.equal((await read(id, 'bundle', owner, 2)).json.sha256, canonicalHash(folder));
  assert.equal((await read(id, 'bundle', owner, 4)).status, 404);
  assert.equal((await read(id, 'bundle', owner, 'invalid')).status, 404);
});

test('requires one upload format, a literal root entry, and strict file objects', async () => {
  for (const body of [
    {}, { content: '', files: [entry()] }, { content: null, files: [entry()] },
    { content: '<p>x</p>', files: null }, { files: [] }, { files: null },
    { files: [file('INDEX.HTML')] }, { files: [file('dir/index.html')] }, { files: [file('index.html/asset')] },
    { files: [entry(), { path: 'data', data: 'AA==', extra: 1 }] }, { files: [entry(), null] },
    { files: [entry(), { path: 'data', data: 42 }] }, { files: [entry(), { data: 'AA==' }] },
  ]) assert.equal((await publish(body)).status, 400, JSON.stringify(body));
  const { json: { id } } = await publish({ files: [entry()] });
  assert.equal((await update(id, { content: '<p>now what?</p>', files: [entry()] })).status, 400);
  assert.equal((await read(id, 'bundle')).json.version, 1);
});

test('rejects noncanonical base64 and unsafe, colliding, or conflicting paths before storing', async () => {
  const oldFolders = (await server.storage.listFolders()).sort();
  for (const encoding of ['Zg', 'Zg=', 'Zg==\n', ' Zg==', 'Zh==', 'Zg===', '-w==', '_w==', '%%%%']) {
    assert.equal((await publish({ files: [entry(), { path: 'asset.bin', data: encoding }] })).status, 400, encoding);
  }
  for (const bad of ['../outside', 'assets/../outside', 'assets/./file', '/root', '.hidden', 'foo//bar', 'foo/', 'foo\\bar', 'C:/x', 'foo%2fbar', 'x y', 'ñ.html', 'file\u0000.txt', 'a\n', 'a'.repeat(201), 'a.', 'a./b', 'CON', 'prn.txt', 'Assets/AUX/data', 'NUL.bin', 'com1', 'Dir/LPT9.txt']) {
    assert.equal((await publish({ files: [entry(), file(bad)] })).status, 400, bad);
  }
  for (const [a, b] of [['a', 'a'], ['A', 'a'], ['Dir/a', 'dir/b'], ['Assets/Dir/a', 'Assets/dir/b'], ['css', 'css/main.css'], ['css/main.css', 'css'], ['css/main.css', 'CSS']]) {
    assert.equal((await publish({ files: [entry(), file(a), file(b)] })).status, 400, `${a} / ${b}`);
  }
  assert.equal((await publish({ files: [entry(), file('INDEX.HTML/asset')] })).status, 400);
  assert.deepEqual((await server.storage.listFolders()).sort(), oldFolders);
});

test('enforces decoded byte and file caps and accepts exact boundaries', async () => {
  const index = entry();
  const max = 2 * 1024 * 1024;
  const bulk = file('a'.repeat(200), Buffer.alloc(max - Buffer.from(index.data, 'base64').length));
  const extra = Array.from({ length: 126 }, (_, n) => file(`assets/zero-${n}`, ''));
  const { status } = await publish({ files: [index, bulk, ...extra] });
  assert.equal(status, 201);
  assert.equal((await publish({ files: [index, bulk, file('one-more-byte', 'x')] })).status, 413);
  assert.equal((await publish({ files: [index, bulk, ...extra, file('one-more-file', '')] })).status, 413);
  // The server may close before a client finishes uploading. Flush only the
  // declared size and check that the server refuses it without reading a body.
  const oversizedStatus = await new Promise((resolve, reject) => {
    const req = http.request(server.base + base, { method: 'POST', headers: {
      Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json', 'Content-Length': 3 * 1024 * 1024,
    } }, (res) => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('no early size rejection')));
    req.flushHeaders();
  });
  assert.equal(oversizedStatus, 413);
});

test('bundles retain the server-side scanner and fail closed if stored bytes change', async () => {
  const bad = await publish({ files: [entry(), file('config.js', 'client_secret: abcdefgh12345')], allow_secrets: true });
  assert.equal(bad.status, 422);
  assert.ok(!bad.text.includes('abcdefgh12345'));
  const { json: { id } } = await publish({ files: [entry(), file('a.txt', 'one')] });
  const root = path.join(server.dir, id);
  const prefix = (await readdir(root)).find((name) => name.startsWith('v0001-'));
  await writeFile(path.join(root, prefix, 'a.txt'), 'two');
  const corrupt = await read(id, 'bundle');
  assert.equal(corrupt.status, 500);
  assert.deepEqual(corrupt.json, { error: 'internal error' });
});

test('a failed multi-file version never becomes visible', async (t) => {
  const objects = new Map();
  const faulty = await startServer({ storage: {
    async get(key) { return objects.get(key) ?? null; },
    async put(key, data) {
      if (key.endsWith('/bad.txt')) throw new Error('simulated storage outage');
      const etag = String(objects.size);
      objects.set(key, { data, etag });
      return { etag };
    },
  } });
  t.after(() => faulty.close());
  const first = await faulty.call('POST', base, { token: owner, body: { name: 'Stays intact', files: [entry()] } });
  assert.equal(first.status, 201);
  const route = `${base}/${first.json.id}`;
  const broken = await faulty.call('PUT', route + '/content', { token: owner, body: { files: [entry('new'), file('bad.txt')] } });
  assert.equal(broken.status, 500);
  assert.equal((await faulty.call('GET', route + '/bundle', { token: owner })).json.version, 1);
  assert.equal((await faulty.call('GET', route + '/bundle?v=2', { token: owner })).status, 404);
});
