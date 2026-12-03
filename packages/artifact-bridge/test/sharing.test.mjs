// Sharing engine against the real service code (development server: real checks, fake issuer, disk storage).
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile, readFile, mkdir, readdir, symlink } from 'node:fs/promises'
import { startDevServer, DEV_USERS, DEV_GROUPS } from '../../../services/artifact-service/src/dev-server.js'
import { createServiceClient, assertSafeBaseUrl, ServiceError } from '../sharing/client.js'
import { createDevTokenProvider, createDevDirectory } from '../sharing/tokens.js'
import { createSharing } from '../sharing/engine.js'
import { ArtifactRequestError } from '../present.js'

let dev, root
before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'share-')); dev = await startDevServer({ dataDir: path.join(root, 'svc') }) })
after(async () => { await dev.close(); await rm(root, { recursive: true, force: true }) })

async function person(user) {
  const cwd = await mkdtemp(path.join(root, user + '-'))
  const getToken = createDevTokenProvider({ baseUrl: dev.url, user })
  const client = createServiceClient({ baseUrl: dev.url, getToken })
  const sharing = createSharing({ cwd, client, directory: createDevDirectory({ baseUrl: dev.url }), identity: getToken.identity, linksFile: path.join(root, 'links', path.basename(cwd) + '.json') })
  return { cwd, client, sharing, getToken }
}
const HTML = '<!doctype html><title>Board</title><h1>Rev C</h1>'
const put = async (cwd, rel, text = HTML) => { await mkdir(path.dirname(path.join(cwd, rel)), { recursive: true }); await writeFile(path.join(cwd, rel), text) }
const rejects = (p, status) => assert.rejects(p, (e) => e instanceof ServiceError && (status === undefined || e.status === status), `expected ServiceError ${status}`)

test('plain http is refused except to this machine; credentials in URLs refused', () => {
  assert.equal(assertSafeBaseUrl('https://artifacts.corp.example/api/'), 'https://artifacts.corp.example/api')
  assert.equal(assertSafeBaseUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
  for (const bad of ['http://artifacts.corp.example', 'ftp://x', 'nonsense', 'https://u:p@host/']) assert.throws(() => assertSafeBaseUrl(bad), ServiceError, bad)
  assert.throws(() => createDevTokenProvider({ baseUrl: 'https://artifacts.corp.example', user: 'alice' }), /this machine/)
})

test('alice shares a file privately; nothing is visible to bob until she grants access', async () => {
  const alice = await person('alice'); const bob = await person('bob')
  await put(alice.cwd, 'board.html')
  const r = await alice.sharing.share({ path: 'board.html', name: 'Board rev C' })
  assert.equal(r.created, true); assert.equal(r.scope, 'private'); assert.equal(r.version, 1)
  const st = JSON.parse(await readFile(path.join(alice.cwd, '.grotta/state.json'), 'utf8'))
  assert.equal(st.mine.length, 1); assert.equal(st.mine[0].path, 'board.html'); assert.equal(st.user.upn, 'alice@dev.local')
  assert.ok(st.directory.length >= 6)
  await rejects(bob.client.get(r.id), 404)
  assert.deepEqual((await bob.sharing.sync()).shared, [])
  // share with Bob by name
  const bobId = DEV_USERS[1].oid
  await alice.sharing.setAccess({ path: 'board.html', acl: [{ type: 'user', id: bobId, role: 'viewer' }] })
  const bst = await bob.sharing.sync()
  assert.equal(bst.shared.length, 1); assert.equal(bst.shared[0].role, 'viewer'); assert.equal(bst.shared[0].acl, undefined)
})

test('bob opens it: a verified local copy that renders like any artifact; he cannot modify it', async () => {
  const alice = await person('alice'); const bob = await person('bob')
  await put(alice.cwd, 'a.html')
  const r = await alice.sharing.share({ path: 'a.html', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  const o = await bob.sharing.open({ id: r.id })
  assert.equal(o.path, `.grotta/shared/${r.id}/v1.html`); assert.equal(o.role, 'viewer'); assert.equal(o.owner.upn, 'alice@dev.local')
  assert.equal(await readFile(path.join(bob.cwd, o.path), 'utf8'), HTML)
  await rejects(bob.client.update(r.id, '<p>tamper</p>'), 403)
  await rejects(bob.client.setAccess(r.id, { scope: 'org' }), 403)
  await rejects(bob.client.remove(r.id), 403)
  await rejects(bob.sharing.share({ path: o.path }), 400) // cannot re-share a copy
})

test('sharing with a group; people outside the group get nothing; revoke works', async () => {
  const alice = await person('alice'); const bob = await person('bob'); const dave = await person('dave')
  await put(alice.cwd, 'g.html')
  const r = await alice.sharing.share({ path: 'g.html', acl: [{ type: 'group', id: DEV_GROUPS[0].oid, role: 'viewer' }] })
  await bob.sharing.open({ id: r.id })
  await rejects(dave.sharing.open({ id: r.id }), 404)
  await alice.sharing.setAccess({ path: 'g.html', acl: [] })
  await rejects(bob.sharing.open({ id: r.id }), 404)
})

test('editing and re-sharing publishes a new version, not a new artifact', async () => {
  const alice = await person('alice')
  await put(alice.cwd, 'v.html')
  const a = await alice.sharing.share({ path: 'v.html' })
  const same = await alice.sharing.share({ path: 'v.html' })
  assert.equal(same.id, a.id); assert.equal(same.version, 1, 'unchanged file adds no version')
  await put(alice.cwd, 'v.html', HTML + '<p>edit</p>')
  const b = await alice.sharing.share({ path: 'v.html' })
  assert.equal(b.id, a.id); assert.equal(b.version, 2); assert.equal(b.created, false)
})

test('stop sharing deletes it; a stale link is replaced by a fresh publish', async () => {
  const alice = await person('alice'); const bob = await person('bob')
  await put(alice.cwd, 's.html')
  const a = await alice.sharing.share({ path: 's.html', scope: 'org' })
  await bob.sharing.open({ id: a.id })
  await alice.sharing.stopSharing({ path: 's.html' })
  await rejects(bob.sharing.open({ id: a.id }), 404)
  await rejects(alice.sharing.stopSharing({ path: 's.html' }), 404)
  const again = await alice.sharing.share({ path: 's.html' })
  assert.notEqual(again.id, a.id)
  // deleted behind her back (link now stale)
  await alice.client.remove(again.id)
  const fresh = await alice.sharing.share({ path: 's.html' })
  assert.notEqual(fresh.id, again.id); assert.equal(fresh.created, true)
})

test('only publishers can publish; the service message reaches the caller', async () => {
  const bob = await person('bob')
  await put(bob.cwd, 'x.html')
  await rejects(bob.sharing.share({ path: 'x.html' }), 403)
})

test('a tampered download is not saved', async () => {
  const alice = await person('alice')
  await put(alice.cwd, 't.html')
  const r = await alice.sharing.share({ path: 't.html' })
  const evil = createSharing({ cwd: alice.cwd, directory: undefined, linksFile: path.join(root, 'links', 'evil.json'), client: { ...alice.client, get: alice.client.get, readContent: async () => ({ content: Buffer.from('<p>evil</p>'), version: 1, sha256: '0'.repeat(64), role: 'owner' }) } })
  await rejects(evil.open({ id: r.id }), 502)
  await assert.rejects(readFile(path.join(alice.cwd, '.grotta/shared', r.id, 'v1.html')))
})

test('bad ids and path escapes never touch the filesystem or network', async () => {
  const alice = await person('alice')
  for (const id of ['../x', 'a/b', '', 'short', 'a' + 'x'.repeat(40)]) await rejects(alice.sharing.open({ id }), 400)
  await assert.rejects(alice.sharing.share({ path: '../outside.html' }), ArtifactRequestError)
  await assert.rejects(alice.sharing.share({ path: '/etc/passwd' }), ArtifactRequestError)
})

test('expired token is renewed once, transparently', async () => {
  const alice = await person('alice')
  let calls = 0
  const flaky = createServiceClient({ baseUrl: dev.url, getToken: async ({ force } = {}) => { calls++; return force ? alice.getToken({ force: true }) : 'expired.token.value' } })
  assert.ok(Array.isArray(await flaky.list()))
  assert.equal(calls, 2)
})

test('network failure and redirects surface as readable errors', async () => {
  const down = createServiceClient({ baseUrl: 'http://127.0.0.1:1', getToken: async () => 't' })
  await rejects(down.list(), 0)
  const redirecting = createServiceClient({ baseUrl: 'https://x.example', getToken: async () => 't', fetchImpl: async (_u, o) => { assert.equal(o.redirect, 'error'); throw new TypeError('redirect') } })
  await rejects(redirecting.list(), 0)
})

test('the links map cannot live in the workspace, and a doctored workspace cannot redirect a share', async () => {
  const alice = await person('alice')
  assert.throws(() => createSharing({ cwd: alice.cwd, client: alice.client, linksFile: path.join(alice.cwd, '.grotta/links.json') }), /inside the workspace/)
  assert.throws(() => createSharing({ cwd: alice.cwd, client: alice.client, linksFile: 'links.json' }), /absolute/)
  await put(alice.cwd, 'one.html'); await put(alice.cwd, 'two.html', HTML + '<!--two-->')
  const one = await alice.sharing.share({ path: 'one.html', scope: 'org' })
  // The model plants a fake map and a fake state in the workspace pointing two.html at the org-wide artifact.
  await mkdir(path.join(alice.cwd, '.grotta'), { recursive: true })
  await writeFile(path.join(alice.cwd, '.grotta/links.json'), JSON.stringify({ version: 1, links: { 'two.html': { id: one.id, sha256: 'x' } } }))
  const two = await alice.sharing.share({ path: 'two.html' })
  assert.notEqual(two.id, one.id, 'two.html got its own artifact; the planted map was ignored')
  const bob = await person('bob')
  assert.equal((await bob.sharing.open({ id: one.id })).version, 1)
  assert.equal(await readFile(path.join(bob.cwd, `.grotta/shared/${one.id}/v1.html`), 'utf8'), HTML, 'the org-wide artifact was not overwritten')
})


const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwioAAAAASUVORK5CYII=', 'base64')
const digestOf = (files) => createHash('sha256').update(JSON.stringify(files)).digest('hex')

async function putFolder(cwd) {
  await put(cwd, 'board/index.html', HTML + '<img src="assets/icon.png">')
  await put(cwd, 'board/assets/icon.png', PNG)
  await put(cwd, 'board/assets/style.css', 'body{color:green}')
}

test('folder publish, unchanged re-share, version update, download, access, and revoke', async () => {
  const alice = await person('alice'); const bob = await person('bob'); const carol = await person('carol')
  await putFolder(alice.cwd)
  const original = await alice.sharing.share({ path: 'board/', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  assert.equal(original.path, 'board')
  assert.equal(original.kind, 'folder')
  assert.equal(original.version, 1)
  await rejects(alice.client.readContent(original.id), 415)
  await rejects(carol.sharing.open({ id: original.id }), 404)
  const copy = await bob.sharing.open({ id: original.id })
  assert.equal(copy.kind, 'folder')
  assert.equal(copy.role, 'viewer')
  assert.equal(copy.path, `.grotta/shared/${original.id}/v1`)
  assert.deepEqual(await readFile(path.join(bob.cwd, copy.path, 'assets/icon.png')), PNG)
  assert.equal(await readFile(path.join(bob.cwd, copy.path, 'index.html'), 'utf8'), HTML + '<img src="assets/icon.png">')
  const preview = createHash('sha256').update(copy.path).digest('hex') + '.json'
  const snapshot = JSON.parse(await readFile(path.join(bob.cwd, '.grotta/previews', preview), 'utf8'))
  assert.equal(snapshot.path, copy.path)
  assert.deepEqual(snapshot.files.map((f) => f.path), ['assets/icon.png', 'assets/style.css', 'index.html'])
  assert.deepEqual(await bob.sharing.open({ id: original.id }), copy)
  for (const input of [copy.path, copy.path + '/index.html']) await rejects(bob.sharing.share({ path: input }), 400)

  const unchanged = await alice.sharing.share({ path: 'board' })
  assert.equal(unchanged.id, original.id)
  assert.equal(unchanged.version, 1)
  await put(alice.cwd, 'board/assets/style.css', 'body{color:red}')
  const updated = await alice.sharing.share({ path: 'board' })
  assert.equal(updated.id, original.id)
  assert.equal(updated.version, 2)
  const firstVersion = await bob.client.readBundle(original.id, 1)
  assert.equal(firstVersion.sha256, digestOf(firstVersion.files))
  assert.equal(firstVersion.version, 1)
  const latest = await bob.sharing.open({ id: original.id })
  assert.equal(latest.path, `.grotta/shared/${original.id}/v2`)
  assert.equal(await readFile(path.join(bob.cwd, latest.path, 'assets/style.css'), 'utf8'), 'body{color:red}')
  assert.equal(await readFile(path.join(bob.cwd, copy.path, 'assets/style.css'), 'utf8'), 'body{color:green}')
  await alice.sharing.setAccess({ path: 'board', acl: [] })
  await rejects(bob.sharing.open({ id: original.id }), 404)
  await alice.sharing.stopSharing({ path: 'board' })
  await rejects(alice.client.get(original.id), 404)
})

function fakeFolderClient(body) {
  const unavailable = async () => { throw new ServiceError(415, 'Folder artifact') }
  return { get: async () => ({ name: 'Package' }), readContent: unavailable, readBundle: async () => body, list: async () => [] }
}

const id = 'aAAAAAAAAAAAAAAAA'
const goodFiles = [{ path: 'index.html', data: Buffer.from(HTML).toString('base64') }]
const goodBody = { version: 1, sha256: digestOf(goodFiles), files: goodFiles, role: 'viewer' }

async function fakeFolderReader(body = goodBody) {
  const cwd = await mkdtemp(path.join(root, 'fake-folder-'))
  return { cwd, sharing: createSharing({ cwd, client: fakeFolderClient(body), linksFile: path.join(root, 'links', path.basename(cwd) + '.json') }) }
}

test('folder download rejects malformed file lists, version and checksum before writing', async () => {
  const bad = [
    { ...goodBody, version: '1' }, { ...goodBody, sha256: '' }, { ...goodBody, sha256: '0'.repeat(64) },
    { ...goodBody, files: [...goodFiles, { path: '../escape', data: 'YQ==' }] },
    { ...goodBody, files: [...goodFiles, { path: 'asset', data: 'YQ' }] },
    { ...goodBody, files: [...goodFiles, { path: 'INDEX.HTML', data: 'YQ==' }] },
  ]
  for (const body of bad) {
    const { cwd, sharing } = await fakeFolderReader(body)
    await rejects(sharing.open({ id }), 502)
    assert.deepEqual(await readdir(cwd), [])
  }
})

test('folder cache refuses symlinked ancestors, version directory, and cached assets', async () => {
  for (const rel of ['.grotta', '.grotta/shared', `.grotta/shared/${id}`, `.grotta/shared/${id}/v1`, `.grotta/shared/${id}/v1/index.html`]) {
    const { cwd, sharing } = await fakeFolderReader()
    const outside = await mkdtemp(path.join(root, 'outside-'))
    const dest = path.join(cwd, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    if (rel.endsWith('/index.html')) {
      await put(outside, 'index.html', 'outside')
      await symlink(path.join(outside, 'index.html'), dest, 'file')
    } else {
      await symlink(outside, dest, 'dir')
    }
    await rejects(sharing.open({ id }), 409)
    if (rel.endsWith('/index.html')) {
      assert.equal(await readFile(path.join(outside, 'index.html'), 'utf8'), 'outside')
    } else {
      assert.deepEqual(await readdir(outside), [])
    }
  }
})

test('sharing client keeps legacy string updates and sends exactly one payload field', async () => {
  const requests = []
  const client = createServiceClient({ baseUrl: dev.url, getToken: async () => 'fake', fetchImpl: async (_, { body }) => {
    requests.push(JSON.parse(body))
    return new Response('{}')
  } })
  await client.publish({ name: 'Legacy', content: HTML })
  await client.update(id, HTML)
  await client.publish({ name: 'Folder', files: goodFiles })
  await client.update(id, { files: goodFiles })
  assert.deepEqual(requests, [{ name: 'Legacy', content: HTML }, { content: HTML }, { name: 'Folder', files: goodFiles }, { files: goodFiles }])
  assert.throws(() => client.publish({ name: 'Both', content: HTML, files: goodFiles }), ServiceError)
  assert.throws(() => client.update(id, {}), ServiceError)
  assert.equal(requests.length, 4)
})
