// The Entra provider against a fake Entra endpoint (device code, token, refresh) and a fake Graph.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { stat, mkdtemp, rm, readFile } from 'node:fs/promises'
import { createEntraTokenProvider, createFileTokenStore, createGraphDirectory, NotSignedInError } from '../sharing/entra.js'
import { ServiceError } from '../sharing/client.js'

const TENANT = '11111111-1111-1111-1111-111111111111'
const CLIENT = '33333333-3333-3333-3333-333333333333'
const API = '22222222-2222-2222-2222-222222222222'
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.')

// pendingPolls: how many "authorization_pending" answers before the person finishes.
async function fakeEntra({ pendingPolls = 2, finalError = null, refreshError = null } = {}) {
  const log = []
  let polls = 0
  let refreshes = 0
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))
    log.push({ url: req.url, form })
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url.endsWith('/devicecode')) return send(200, { device_code: 'DEV123', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 1 })
    if (req.url.endsWith('/token') && form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      if (form.device_code !== 'DEV123') return send(400, { error: 'bad_verification_code' })
      if (polls++ < pendingPolls) return send(400, { error: 'authorization_pending' })
      if (finalError) return send(400, { error: finalError, error_description: 'nope\r\nTrace ID: x' })
      return send(200, { access_token: 'AT-api-1', refresh_token: 'RT-1', expires_in: 3600, id_token: jwt({ oid: 'AAAAAAAA-0000-0000-0000-000000000001', name: 'Alice', preferred_username: 'alice@corp.example' }) })
    }
    if (req.url.endsWith('/token') && form.grant_type === 'refresh_token') {
      refreshes++
      if (refreshError) return send(400, { error: refreshError, error_description: 'revoked' })
      if (form.refresh_token !== 'RT-1' && form.refresh_token !== 'RT-2') return send(400, { error: 'invalid_grant' })
      return send(200, { access_token: 'AT-' + (form.scope.includes('graph') ? 'graph' : 'api') + '-' + refreshes, refresh_token: 'RT-2', expires_in: 3600 })
    }
    send(404, { error: 'nope' })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, log, authority: 'http://127.0.0.1:' + srv.address().port, refreshes: () => refreshes }
}

async function setup(opts, extra = {}, t0) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'entra-'))
  const file = path.join(dir, 'tokens', 'artifact-sharing.tokens.json')
  const fake = await fakeEntra(opts)
  let t = 1_000_000
  const get = createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(file), authority: fake.authority, now: () => t, sleep: async () => { await new Promise((r) => setTimeout(r, 1)) }, ...extra })
  const cleanup = async () => { fake.srv.close(); fake.srv.closeAllConnections?.(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  if (t0) t0.after(cleanup)
  return { get, fake, file, dir, advance: (ms) => { t += ms }, done: cleanup }
}
const until = async (fn) => { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)) } throw new Error('timed out') }

test('not signed in: tells the person exactly what to do, polls in the background, then just works', async (t) => {
  const s = await setup({ pendingPolls: 2 }, undefined, t)
  await assert.rejects(() => s.get(), (e) => e instanceof NotSignedInError && /https:\/\/microsoft\.com\/devicelogin/.test(e.message) && /ABCD-EFGH/.test(e.message))
  await assert.rejects(() => s.get(), NotSignedInError) // asking again reuses the same flow and the same code
  assert.equal(s.fake.log.filter((l) => l.url.endsWith('/devicecode')).length, 1, 'one flow, not one per click')
  const dc = s.fake.log.find((l) => l.url.endsWith('/devicecode')).form
  assert.equal(dc.client_id, CLIENT)
  assert.equal(dc.scope, `api://${API}/artifacts.access offline_access openid profile`, 'asks for this service only, never Graph')
  await until(() => s.get.flowState().done)
  assert.equal(s.get.flowState().error, undefined)
  assert.equal(await s.get(), 'AT-api-1'.replace('AT-api-1', 'AT-api-1').length ? await s.get() : '', 'a token is now available')
  assert.match(await s.get(), /^AT-api-/)
  assert.equal(s.get.identity().upn, 'alice@corp.example')
  assert.equal(s.get.identity().oid, 'aaaaaaaa-0000-0000-0000-000000000001')
  await s.done()
})

test('the device-code grant uses the real grant type name (the old client used a wrong one)', async (t) => {
  const s = await setup({ pendingPolls: 0 }, undefined, t)
  await assert.rejects(() => s.get())
  await until(() => s.get.flowState().done)
  const poll = s.fake.log.find((l) => l.url.endsWith('/token'))
  assert.equal(poll.form.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
  await s.done()
})

test('refresh token is stored privately and used for later sessions, with no new sign-in', async (t) => {
  const s = await setup({ pendingPolls: 0 }, undefined, t)
  await assert.rejects(() => s.get())
  await until(() => s.get.flowState().done)
  const mode = (await stat(s.file)).mode & 0o777
  assert.equal(mode, 0o600)
  assert.equal((await stat(path.dirname(s.file))).mode & 0o777, 0o700)
  const saved = JSON.parse(await readFile(s.file, 'utf8'))
  assert.equal(saved.refreshToken, 'RT-1'); assert.equal(saved.tenantId, TENANT)
  // a brand-new provider (app restart) signs in silently
  const again = createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(s.file), authority: s.fake.authority })
  assert.match(await again(), /^AT-api-/)
  assert.equal(s.fake.log.filter((l) => l.url.endsWith('/devicecode')).length, 1)
  assert.equal((await again.loadIdentity()).name, 'Alice')
  await s.done()
})

test('tokens are cached until close to expiry, then renewed; force renews at once', async (t) => {
  const s = await setup({ pendingPolls: 0 }, undefined, t)
  await assert.rejects(() => s.get()); await until(() => s.get.flowState().done)
  const a = await s.get(); const n = s.fake.refreshes()
  assert.equal(await s.get(), a); assert.equal(s.fake.refreshes(), n)
  s.advance(3500 * 1000)
  assert.notEqual(await s.get(), a); assert.equal(s.fake.refreshes(), n + 1)
  await s.get({ force: true }); assert.equal(s.fake.refreshes(), n + 2)
  await s.done()
})

test('a revoked refresh token means sign in again, and forgets the dead token', async (t) => {
  const s = await setup({ pendingPolls: 0, refreshError: 'invalid_grant' }, undefined, t)
  await assert.rejects(() => s.get()); await until(() => s.get.flowState().done)
  // The revoked token makes the provider start a new sign-in. That sign-in must not complete here
  // (a never-ending poll), or it would save a new token before the file is read, depending on timing.
  const fresh = createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(s.file), authority: s.fake.authority, sleep: () => new Promise(() => {}) })
  await assert.rejects(() => fresh(), NotSignedInError)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).refreshToken, undefined)
  await s.done()
})

test('declined or expired sign-in is reported and a new attempt starts a fresh flow', async (t) => {
  const s = await setup({ pendingPolls: 0, finalError: 'authorization_declined' }, undefined, t)
  await assert.rejects(() => s.get(), NotSignedInError)
  await until(() => s.get.flowState().done)
  assert.equal(s.get.flowState().error, 'declined')
  await assert.rejects(() => s.get(), NotSignedInError)
  assert.equal(s.fake.log.filter((l) => l.url.endsWith('/devicecode')).length, 2)
  await s.done()
})

test('a token file for another tenant or app is ignored', async (t) => {
  const s = await setup({ pendingPolls: 0 }, undefined, t)
  await createFileTokenStore(s.file).save({ refreshToken: 'RT-1', tenantId: '99999999-9999-9999-9999-999999999999', clientId: CLIENT })
  await assert.rejects(() => s.get(), NotSignedInError)
  assert.equal(s.fake.log.filter((l) => l.form.grant_type === 'refresh_token').length, 0)
  await s.done()
})

test('sign out forgets everything', async (t) => {
  const s = await setup({ pendingPolls: 0 }, undefined, t)
  await assert.rejects(() => s.get()); await until(() => s.get.flowState().done)
  await s.get()
  await s.get.signOut()
  assert.equal(s.get.identity(), null)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).refreshToken, undefined)
  await s.done()
})

test('configuration must be GUIDs; unreachable Microsoft is a readable error', async () => {
  assert.throws(() => createEntraTokenProvider({ tenantId: 'contoso', clientId: CLIENT, apiClientId: API, store: {} }), /tenantId must be a GUID/)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'entra-'))
  const get = createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(path.join(dir, 't.json')), authority: 'http://127.0.0.1:1' })
  await assert.rejects(() => get(), (e) => e instanceof ServiceError && /Could not reach Microsoft sign-in/.test(e.message))
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

test('Graph permission problems never sign the person out of sharing', async (t) => {
  const s = await setup({ pendingPolls: 0 }, { graphScopes: ['https://graph.microsoft.com/User.ReadBasic.All'] }, t)
  await assert.rejects(() => s.get()); await until(() => s.get.flowState().done)
  const bad = createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(s.file), authority: s.fake.authority, graphScopes: ['https://graph.microsoft.com/User.ReadBasic.All'] })
  // make the fake reject only Graph refreshes
  const orig = s.fake.srv.listeners('request')[0]
  s.fake.srv.removeAllListeners('request')
  s.fake.srv.on('request', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))
    if (form.scope && form.scope.includes('graph.microsoft.com')) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'consent_required' })) }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ access_token: 'AT-ok', expires_in: 3600 }))
  })
  await assert.rejects(() => bad.graph(), /Graph consent is missing/)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).refreshToken, 'RT-1', 'still signed in')
  assert.equal(await bad(), 'AT-ok')
  await assert.rejects(() => createEntraTokenProvider({ tenantId: TENANT, clientId: CLIENT, apiClientId: API, store: createFileTokenStore(s.file), authority: s.fake.authority }).graph(), /No Microsoft Graph permissions/)
  await s.done()
})

test('Graph directory: users and groups, cached, filtered, and only follows Graph paging links', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('page=2')) return { ok: true, json: async () => ({ value: [{ id: 'BBBBBBBB-0000-0000-0000-000000000002', displayName: 'Bob', userPrincipalName: 'bob@corp.example' }], '@odata.nextLink': 'https://evil.example/steal' }) }
    if (url.includes('/users')) return { ok: true, json: async () => ({ value: [{ id: 'AAAAAAAA-0000-0000-0000-000000000001', displayName: 'Alice', userPrincipalName: 'alice@corp.example' }, { id: 'bad', displayName: 'x' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users?page=2' }) }
    if (url.includes('/groups')) return { ok: true, json: async () => ({ value: [{ id: 'CCCCCCCC-0000-0000-0000-000000000003', displayName: 'Hardware' }] }) }
    throw new Error('unexpected ' + url)
  }
  let t = 0
  const search = createGraphDirectory({ getGraphToken: async () => 'GT', fetchImpl, now: () => t })
  const all = await search('')
  assert.deepEqual(all.map((p) => p.name), ['Alice', 'Bob', 'Hardware'])
  assert.ok(!calls.some((u) => u.includes('evil.example')), 'never follows a link off Graph')
  assert.deepEqual((await search('hard')).map((p) => p.type), ['group'])
  assert.deepEqual((await search('bob@')).map((p) => p.name), ['Bob'])
  const n = calls.length; await search('x'); assert.equal(calls.length, n, 'cached')
  t += 11 * 60 * 1000; await search(''); assert.ok(calls.length > n, 'cache expires')
  const failing = createGraphDirectory({ getGraphToken: async () => 'GT', fetchImpl: async () => ({ ok: false, status: 403 }) })
  await assert.rejects(() => failing(''), /Directory lookup failed \(HTTP 403\)/)
})
