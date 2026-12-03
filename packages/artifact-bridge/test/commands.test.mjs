import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm, writeFile, readFile, mkdir, readdir, symlink } from 'node:fs/promises'
import { startDevServer, DEV_USERS } from '../../../services/artifact-service/src/dev-server.js'
import { runArtifactCommand, parseArtifactInput, registerArtifactCommand } from '../commands.js'
import { loadSettings, SettingsError, settingsPath } from '../sharing/settings.js'

let dev, root
before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'cmd-')); dev = await startDevServer({ dataDir: path.join(root, 'svc') }) })
after(async () => { await dev.close(); await rm(root, { recursive: true, force: true }) })

const HTML = '<!doctype html><h1>Hi</h1>'
async function ws(user) {
  const cwd = await mkdtemp(path.join(root, user + '-'))
  await writeFile(path.join(cwd, 'page.html'), HTML)
  const settings = async () => ({ mode: 'dev', url: dev.url, user })
  const run = (input, sessionId) => runArtifactCommand({ rawInput: typeof input === 'string' ? input : JSON.stringify(input), cwd, sessionId, settings, linksDir: path.join(root, 'links') })
  const last = async () => JSON.parse(await readFile(path.join(cwd, '.grotta/last-result.json'), 'utf8'))
  return { cwd, run, last }
}

test('share, update, change access, stop: short sentences, details in last-result.json', async () => {
  const a = await ws('alice')
  let r = await a.run({ op: 'share', path: 'page.html', name: 'Demo page' })
  assert.deepEqual(r, { kind: 'success', text: 'Shared "Demo page" (version 1): only you can see it.' })
  assert.equal((await a.last()).data.id.length, 17)
  r = await a.run({ op: 'access', path: 'page.html', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  assert.equal(r.text, 'Sharing for "Demo page" updated: shared with 1 person or group.')
  r = await a.run({ op: 'share', path: 'page.html' })
  assert.match(r.text, /^Updated "Demo page" \(version 1\): shared with 1 person or group\.$/, 'unchanged file, access kept')
  r = await a.run({ op: 'access', path: 'page.html', scope: 'org' })
  assert.match(r.text, /everyone in the company/)
  r = await a.run({ op: 'stop', path: 'page.html' })
  assert.match(r.text, /Stopped sharing "Demo page"/)
})

test('bob opens what alice shared; the tab can find the copy via last-result.json', async () => {
  const a = await ws('alice'); const b = await ws('bob')
  await a.run({ op: 'share', path: 'page.html', name: 'For Bob', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  const id = (await a.last()).data.id
  const r = await b.run({ op: 'open', id })
  assert.equal(r.kind, 'success'); assert.match(r.text, /Opened "For Bob" shared by Alice Hardware \(version 1\)/)
  const last = await b.last()
  assert.equal(last.data.path, `.grotta/shared/${id}/v1.html`)
  assert.equal(last.data.kind, undefined)
  assert.equal(await readFile(path.join(b.cwd, last.data.path), 'utf8'), HTML)
  const state = JSON.parse(await readFile(path.join(b.cwd, '.grotta/state.json'), 'utf8'))
  assert.equal(state.shared[0].name, 'For Bob')
})

test('sidebar shared-open rechecks access and returns its own path, not last-result.json', async () => {
  const a = await ws('alice'); const b = await ws('bob'); const c = await ws('carol')
  await a.run({ op: 'share', path: 'page.html', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  const id = (await a.last()).data.id
  await mkdir(path.join(b.cwd, '.grotta'))
  const staleFile = path.join(b.cwd, '.grotta', 'last-result.json')
  await writeFile(staleFile, '{"data":{"path":"wrong.html"}}')
  assert.equal((await c.run({ op: 'shared-open', id })).kind, 'error')
  assert.equal((await b.run({ op: 'shared-open', id: '../invalid' })).kind, 'error')
  const opened = `.grotta/shared/${id}/v1.html`
  assert.deepEqual(await b.run({ op: 'shared-open', id }), { kind: 'success', text: 'ARTIFACT-PATH ' + JSON.stringify(opened) })
  assert.equal(await readFile(path.join(b.cwd, opened), 'utf8'), HTML)
  assert.equal(await readFile(staleFile, 'utf8'), '{"data":{"path":"wrong.html"}}')
})

test('publishing and opening a share never transfers the linked private chat', async () => {
  const a = await ws('alice'); const b = await ws('bob'); const c = await ws('carol')
  await a.run({ op: 'local-open', path: 'page.html', sessionId: 'spoofed-chat' }, 'chat-original')
  assert.equal((await a.run({ op: 'share', path: 'page.html', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] }, 'chat-publish')).kind, 'success')
  const id = (await a.last()).data.id
  assert.equal((await b.run({ op: 'shared-open', id }, 'chat-recipient')).kind, 'success')
  assert.equal((await b.run({ op: 'open', id }, 'chat-later')).kind, 'success')
  assert.equal((await c.run({ op: 'shared-open', id }, 'chat-denied')).kind, 'error')
  const getCatalog = async (ws) => JSON.parse(await readFile(path.join(ws.cwd, '.grotta/local-artifacts.json'), 'utf8'))
  assert.equal((await getCatalog(a)).sharedThreads[id], 'chat-original')
  assert.equal((await getCatalog(b)).sharedThreads[id], 'chat-recipient')
  await assert.rejects(getCatalog(c), { code: 'ENOENT' })
  const meta = await dev.storage.get(`${id}/meta.json`)
  assert.doesNotMatch(meta.data.toString(), /chat-original|chat-publish|chat-recipient|chat-later|chat-denied|spoofed-chat/)
})

test('sidebar local-open validates workspace artifacts offline and refreshes a folder snapshot', async () => {
  const { cwd } = await ws('alice')
  let settingsCalls = 0
  const run = (input) => runArtifactCommand({ rawInput: JSON.stringify(input), cwd, settings: async () => { settingsCalls++; throw new Error('local open is offline') } })
  assert.deepEqual(await run({ op: 'local-open', path: './page.html' }), { kind: 'success', text: 'ARTIFACT-PATH "page.html"' })
  await mkdir(path.join(cwd, 'folder'))
  const index = path.join(cwd, 'folder/index.html')
  await writeFile(index, HTML)
  assert.deepEqual(await run({ op: 'local-open', path: 'folder/' }), { kind: 'success', text: 'ARTIFACT-PATH "folder"' })
  const folder = path.join(cwd, '.grotta', 'previews')
  const [preview] = await readdir(folder)
  await writeFile(index, HTML + '<p>new</p>')
  await run({ op: 'local-open', path: 'folder' })
  assert.equal(Buffer.from(JSON.parse(await readFile(path.join(folder, preview), 'utf8')).files[0].data, 'base64').toString(), HTML + '<p>new</p>')
  assert.equal((await run({ op: 'local-open', path: '../missing.html' })).kind, 'error')
  await mkdir(path.join(cwd, '.grotta/shared'), { recursive: true })
  await writeFile(path.join(cwd, '.grotta/shared/a.html'), HTML)
  assert.match((await run({ op: 'local-open', path: '.grotta/shared/a.html' })).text, /local artifact/)
  await assert.rejects(readFile(path.join(cwd, '.grotta/last-result.json')), { code: 'ENOENT' })
  assert.equal(settingsCalls, 0)
  const { artifacts } = JSON.parse(await readFile(path.join(cwd, '.grotta/local-artifacts.json'), 'utf8'))
  assert.deepEqual(artifacts.map(({ path, kind }) => [path, kind]), [['folder', 'folder'], ['page.html', undefined]])
})

test('access by ID is ACL-only and still checked by the service', async () => {
  const a = await ws('alice'); const b = await ws('bob'); const c = await ws('carol')
  const bob = { type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }
  const carol = { type: 'user', id: DEV_USERS[2].oid, role: 'owner' }
  await a.run({ op: 'share', path: 'page.html', acl: [bob, carol] })
  const id = (await a.last()).data.id
  assert.equal((await b.run({ op: 'access', id, acl: [] })).kind, 'error')
  assert.equal((await c.run({ op: 'access', id, path: 'page.html', acl: [] })).kind, 'error')
  assert.equal((await c.run({ op: 'access', id: '../invalid', acl: [] })).kind, 'error')
  assert.equal((await c.run({ op: 'access', id, acl: [carol] })).kind, 'success')
  assert.deepEqual((await c.last()).data, { id, name: 'page', scope: 'private', shares: 1 })
  const state = JSON.parse(await readFile(path.join(c.cwd, '.grotta/state.json'), 'utf8'))
  assert.equal(state.mine.find((artifact) => artifact.id === id).latest_version, 1)
  assert.equal((await b.run({ op: 'open', id })).kind, 'error')
})

test('refresh reports counts', async () => {
  const a = await ws('alice')
  assert.match((await a.run({ op: 'refresh' })).text, /^Refreshed sharing: \d+ yours, \d+ shared with you\.$/)
})

test('failures are readable and never leak internals', async () => {
  const b = await ws('bob')
  assert.deepEqual(await b.run({ op: 'share', path: 'page.html' }), { kind: 'error', text: 'publishing requires the artifact publisher role' })
  assert.equal((await b.last()).ok, false)
  assert.match((await b.run({ op: 'open', id: 'aNOTAREALARTIFACT' })).text, /not found/)
  assert.match((await b.run({ op: 'open', id: '../../etc' })).text, /not an artifact id/)
  assert.match((await b.run({ op: 'share', path: '../x.html' })).text, /File not found|inside the working directory/)
  for (const bad of ['', '   ', 'not json', '[]', '{"op":"drop"}', '{"op":"share"}', '{"op":"open"}', '{"op":"share","path":"a.html","scope":"public"}', '{"op":"access","path":"a.html","acl":"all"}', 'x'.repeat(70000)]) {
    const r = await b.run(bad)
    assert.equal(r.kind, 'error', bad.slice(0, 40)); assert.ok(r.text.length < 200)
  }
  const boom = await runArtifactCommand({ rawInput: '{"op":"refresh"}', cwd: b.cwd, linksDir: path.join(root, 'links'), settings: async () => { throw new TypeError('secret internal /Users/x') } })
  assert.deepEqual(boom, { kind: 'error', text: 'Sharing failed unexpectedly.' })
})

test('service unreachable is a clear message', async () => {
  const b = await ws('alice')
  const r = await runArtifactCommand({ rawInput: '{"op":"refresh"}', cwd: b.cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: 'http://127.0.0.1:1', user: 'alice' }) })
  assert.equal(r.kind, 'error'); assert.match(r.text, /Could not reach/)
})

test('settings: missing, malformed, entra-not-ready, valid', async () => {
  const f = path.join(root, 'settings.json')
  await assert.rejects(() => loadSettings(f), /not set up/)
  await writeFile(f, '{nope'); await assert.rejects(() => loadSettings(f), /not valid JSON/)
  await writeFile(f, '[]'); await assert.rejects(() => loadSettings(f), SettingsError)
  await writeFile(f, '{"mode":"entra"}'); await assert.rejects(() => loadSettings(f), /tenantId/)
  await writeFile(f, '{"mode":"dev","url":"http://127.0.0.1:8787"}'); await assert.rejects(() => loadSettings(f), /"user"/)
  await writeFile(f, '{"mode":"dev","url":"http://127.0.0.1:8787","user":" alice "}')
  assert.deepEqual(await loadSettings(f), { mode: 'dev', url: 'http://127.0.0.1:8787', user: 'alice' })
  assert.equal(settingsPath({ DSH_PROFILE_DIR: '/p' }, '/h'), '/p/artifact-sharing.json')
  assert.equal(settingsPath({}, '/h'), '/h/.dsh/profiles/desktop/artifact-sharing.json')
})

test('registration: a human command only, using the calling agent working directory', async () => {
  const defs = []
  const cwd = (await ws('alice')).cwd
  const seen = []
  registerArtifactCommand({ commands: { register: (d) => defs.push(d) } }, { ensure: async (agent) => { seen.push(agent); return cwd } },
    { settings: async () => ({ mode: 'dev', url: dev.url, user: 'alice' }), linksDir: path.join(root, 'links') })
  assert.equal(defs[0].name, 'artifact')
  const res = await defs[0].handler({ agent: 'A1', rawInput: ' {"op":"refresh"}', signal: new AbortController().signal })
  assert.equal(res.kind, 'success'); assert.deepEqual(seen, ['A1'])
})

test('the parser accepts exactly the documented operations', () => {
  assert.equal(parseArtifactInput('{"op":"refresh"}').op, 'refresh')
  assert.throws(() => parseArtifactInput('{"op":"__proto__"}'))
})

// ---------------------------------------------------------------- entra mode, end to end against a fake Entra
import http from 'node:http'

const ENTRA = { mode: 'entra', url: 'https://artifacts.corp.example', tenantId: '11111111-1111-1111-1111-111111111111', clientId: '33333333-3333-3333-3333-333333333333', apiClientId: '22222222-2222-2222-2222-222222222222', people: false }

test('entra mode: first Share says how to sign in; after signing in the same click works', async () => {
  // A fake Entra whose "access token" is a real dev-issued token, so the real service accepts it.
  let polls = 0
  const entraSrv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))
    const send = (st, b) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (req.url.endsWith('/devicecode')) return send(200, { device_code: 'D', user_code: 'WXYZ-1234', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 1 })
    if (form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') return polls++ < 1 ? send(400, { error: 'authorization_pending' }) : send(200, { access_token: dev.issuer.mint('alice').access_token, refresh_token: 'RT', expires_in: 3600, id_token: ['e30', Buffer.from(JSON.stringify({ oid: DEV_USERS[0].oid, name: 'Alice Hardware', preferred_username: 'alice@dev.local' })).toString('base64url'), 's'].join('.') })
    if (form.grant_type === 'refresh_token') return send(200, { access_token: dev.issuer.mint('alice').access_token, expires_in: 3600 })
    send(404, {})
  })
  await new Promise((r) => entraSrv.listen(0, '127.0.0.1', r))
  const dir = await mkdtemp(path.join(root, 'entra-'))
  const cwd = await mkdtemp(path.join(root, 'alice-entra-'))
  await writeFile(path.join(cwd, 'page.html'), HTML)
  const entra = { authority: 'http://127.0.0.1:' + entraSrv.address().port, tokensFile: path.join(dir, 'tokens.json'), sleep: () => new Promise((r) => setTimeout(r, 5)) }
  // the service address is the loopback dev server; only the settings validator insists on https
  const run = (op) => runArtifactCommand({ rawInput: JSON.stringify(op), cwd, linksDir: path.join(root, 'links'), entra, settings: async () => ({ ...ENTRA, url: dev.url, apiClientId: ENTRA.apiClientId }) })
  try {
    const first = await run({ op: 'share', path: 'page.html', name: 'Via Entra' })
    assert.equal(first.kind, 'error')
    assert.match(first.text, /Sign in to continue: open https:\/\/microsoft\.com\/devicelogin and enter the code WXYZ-1234/)
    for (let i = 0; i < 200; i++) { const r = await run({ op: 'signin' }); if (r.kind === 'success') break; await new Promise((r2) => setTimeout(r2, 10)) }
    const second = await run({ op: 'share', path: 'page.html', name: 'Via Entra' })
    assert.deepEqual(second, { kind: 'success', text: 'Shared "Via Entra" (version 1): only you can see it.' })
    assert.match((await run({ op: 'signin' })).text, /^Signed in( as .+)?\.$/)
    assert.equal((await run({ op: 'signout' })).text, 'Signed out of artifact sharing.')
    const after = await run({ op: 'refresh' })
    assert.equal(after.kind, 'error'); assert.match(after.text, /Sign in to continue/)
    assert.equal(JSON.parse(await readFile(path.join(cwd, '.grotta/last-result.json'), 'utf8')).ok, false)
    assert.ok(!(await readFile(path.join(cwd, '.grotta/last-result.json'), 'utf8')).includes('RT'), 'no token material in workspace files')
  } finally { entraSrv.close(); entraSrv.closeAllConnections?.() }
})

test('settings: entra mode needs GUIDs and an https address', async () => {
  const f = path.join(root, 'settings-entra.json')
  const ok = { mode: 'entra', url: 'https://artifacts.corp.example', tenantId: ENTRA.tenantId.toUpperCase(), clientId: ENTRA.clientId, apiClientId: ENTRA.apiClientId, people: true }
  await writeFile(f, JSON.stringify(ok))
  const got = await loadSettings(f)
  assert.equal(got.mode, 'entra'); assert.equal(got.tenantId, ENTRA.tenantId); assert.equal(got.people, true)
  for (const [k, v] of [['tenantId', 'contoso'], ['clientId', ''], ['apiClientId', 5], ['url', 'http://artifacts.corp.example'], ['url', undefined]]) {
    await writeFile(f, JSON.stringify({ ...ok, [k]: v }))
    await assert.rejects(() => loadSettings(f), SettingsError, k + '=' + v)
  }
  await writeFile(f, JSON.stringify({ ...ok, people: 'yes' })); assert.equal((await loadSettings(f)).people, false)
  await writeFile(f, '{"mode":"other"}'); await assert.rejects(() => loadSettings(f), /"dev" or "entra"/)
})

test('parser accepts signin and signout without a path', () => {
  assert.equal(parseArtifactInput('{"op":"signin"}').op, 'signin')
  assert.equal(parseArtifactInput('{"op":"signout"}').op, 'signout')
})


test('the command exposes downloaded folder paths and kind without changing legacy result shape', async () => {
  const a = await ws('alice'); const b = await ws('bob')
  await mkdir(path.join(a.cwd, 'package'))
  await writeFile(path.join(a.cwd, 'package/index.html'), HTML)
  const shared = await a.run({ op: 'share', path: 'package/', name: 'Folder for Bob', acl: [{ type: 'user', id: DEV_USERS[1].oid, role: 'viewer' }] })
  assert.equal(shared.kind, 'success', shared.text)
  const sent = (await a.last()).data
  assert.equal(sent.kind, 'folder')
  assert.equal(sent.path, 'package')
  const opened = await b.run({ op: 'open', id: sent.id })
  assert.equal(opened.kind, 'success', opened.text)
  const received = (await b.last()).data
  assert.equal(received.kind, 'folder')
  assert.equal(received.path, `.grotta/shared/${sent.id}/v1`)
  assert.equal(await readFile(path.join(b.cwd, received.path, 'index.html'), 'utf8'), HTML)
})

test('the command does not write its error result through a symlinked cache directory', async () => {
  const a = await ws('alice')
  const outside = await mkdtemp(path.join(root, 'outside-'))
  await symlink(outside, path.join(a.cwd, '.grotta'), 'dir')
  assert.equal((await a.run({ op: 'open', id: '../bad' })).kind, 'error')
  assert.deepEqual(await readdir(outside), [])
})
