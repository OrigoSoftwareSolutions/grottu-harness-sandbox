// The /origo-setup endpoints: secret and origin checks, status from the monitor, and that nothing is
// saved unless every check passes.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createSetupHandler } from '../handler.js'

const TOKEN = 'per-launch-secret'
const GUID = '11111111-2222-4333-8444-555555555555'
const body = { artifacts: { url: 'https://artifacts.example.is', tenantId: GUID, clientId: GUID, apiClientId: GUID }, grotta: { baseURL: 'https://grotta.example/api/v1/', apiKey: 'k' }, scope: 'all' }
let server, base, saved, tenantStatus, refreshes, defaults
const monitor = {
  snapshot: () => ({ validatedOnce: true, health: { allOk: true, checkedAt: 't' }, problems: [] }),
  refresh: async () => { refreshes++; return monitor.snapshot() },
}

before(async () => {
  const handler = createSetupHandler({
    token: TOKEN,
    origin: () => base,
    grottaCheck: async () => ({ status: 200, models: ['qwen3.8-flash-next'] }),
    tokenSourceFor: () => async () => 'token',
    isNotSignedIn: () => false,
    readState: async () => ({ artifacts: body.artifacts, hasKey: true }),
    save: async (input) => { saved.push(input) },
    makeDefault: async () => { defaults++; return { grottaIsDefault: true } },
    monitor,
    // Every external call answers 200, except the tenant document when a test says otherwise.
    fetchImpl: async (url) => new Response('{}', { status: String(url).includes('login.microsoftonline.com') ? tenantStatus : 200 }),
  })
  server = http.createServer((req, res) => { if (req.url.startsWith('/origo-setup')) handler(req, res); else res.writeHead(404).end() })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const req = (method, route, { token = TOKEN, origin, json } = {}) => fetch(base + '/origo-setup' + route, {
  method,
  headers: { ...(token ? { 'x-origo-setup-token': token } : {}), ...(origin ? { origin } : {}), ...(json ? { 'content-type': 'application/json' } : {}) },
  body: json ? JSON.stringify(json) : undefined,
})

test('refuses requests without the per-launch secret or from another origin', async () => {
  assert.equal((await req('GET', '/status', { token: '' })).status, 403)
  assert.equal((await req('GET', '/status', { token: 'wrong-secret-of-another-length' })).status, 403)
  assert.equal((await req('GET', '/status', { origin: 'https://evil.example' })).status, 403)
  assert.equal((await req('GET', '/status', { origin: base })).status, 200)
})

test('status reads the monitor; recheck runs it now', async () => {
  refreshes = 0
  assert.equal((await (await req('GET', '/status')).json()).validatedOnce, true)
  assert.equal(refreshes, 0)
  assert.equal((await req('POST', '/recheck')).status, 200)
  assert.equal(refreshes, 1)
})

test('save refuses (409) and writes nothing while any check fails', async () => {
  saved = []; tenantStatus = 404
  const r = await req('POST', '/save', { json: body })
  assert.equal(r.status, 409)
  assert.equal((await r.json()).saved, false)
  assert.equal(saved.length, 0)
})

test('save writes once every check returns 200, with the models Grótta offered, then re-runs the monitor', async () => {
  saved = []; tenantStatus = 200; refreshes = 0
  const r = await req('POST', '/save', { json: body })
  assert.equal(r.status, 200)
  const data = await r.json()
  assert.equal(data.saved, true)
  assert.equal(data.status.validatedOnce, true)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].grotta.apiKey, 'k')
  assert.deepEqual(saved[0].models, ['qwen3.8-flash-next'])
  assert.equal(refreshes, 1)
})

test('make-default is its own operation', async () => {
  defaults = 0
  assert.equal((await (await req('POST', '/make-default')).json()).grottaIsDefault, true)
  assert.equal(defaults, 1)
})

test('bad input is a 400 with the reasons; secrets are never echoed', async () => {
  const r = await req('POST', '/check', { json: { artifacts: { url: 'http://x' }, grotta: { baseURL: 'http://y', apiKey: 'secret-value' } } })
  assert.equal(r.status, 400)
  const text = await r.text()
  assert.match(text, /https/)
  assert.doesNotMatch(text, /secret-value/)
  assert.equal((await req('GET', '/nope')).status, 404)
})
