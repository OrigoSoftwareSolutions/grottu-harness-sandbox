// The connection checks against a real artifact service (the dev server: real routes, real token
// verification, file storage) and a stand-in Grótta. Only Microsoft's tenant document and the host's
// provider test are stand-ins; the latter does what the harness's model discovery does for an
// OpenAI-compatible route: GET <endpoint>/models with the key as a Bearer token.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readInput, runChecks, InputError } from '../checks.js'
import { startDevServer } from '../../../services/artifact-service/src/dev-server.js'
import { createDevTokenProvider } from '../../artifact-bridge/sharing/tokens.js'

const TENANT = '11111111-2222-4333-8444-555555555555'
const KEY = 'grotta-test-key'
let service, grotta, grottaUrl

before(async () => {
  service = await startDevServer({ dataDir: await mkdtemp(path.join(tmpdir(), 'origo-setup-')) })
  grotta = http.createServer((req, res) => {
    const ok = req.url === '/api/v1/models' && req.headers.authorization === 'Bearer ' + KEY
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }).end(ok ? '{"data":[{"id":"qwen3.8-flash-next"},{"id":"other"}]}' : '{"error":"bad key"}')
  })
  await new Promise((r) => grotta.listen(0, '127.0.0.1', r))
  grottaUrl = `http://127.0.0.1:${grotta.address().port}/api/v1/`
})
after(async () => { await service.close?.(); grotta.close() })

const serviceUrl = () => service.url || `http://127.0.0.1:${service.port}`
const fetchWith = (tenantStatus) => (url, init) => String(url).startsWith('https://login.microsoftonline.com/')
  ? Promise.resolve(new Response('{}', { status: String(url).includes(TENANT) ? tenantStatus : 400 }))
  : fetch(url, init)
const grottaCheck = async (draft) => {
  if (!draft || !draft.apiKey) return { status: 401, detail: 'no API key stored' }
  const res = await fetch(grottaUrl + 'models', { headers: { authorization: 'Bearer ' + draft.apiKey } })
  return res.ok ? { status: 200, models: (await res.json()).data.map((m) => m.id) } : { status: res.status, detail: 'HTTP ' + res.status }
}
const input = (grottaDraft = { baseURL: 'https://grotta.test/', apiKey: KEY }) => ({ artifacts: { url: serviceUrl(), tenantId: TENANT, clientId: TENANT, apiClientId: TENANT, people: false }, grotta: grottaDraft })
const devToken = (user = 'alice') => createDevTokenProvider({ baseUrl: serviceUrl(), user })
const notSignedIn = () => false
const states = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.state]))
const run = (o) => runChecks({ input: input(), grottaCheck, getToken: devToken(), isNotSignedIn: notSignedIn, fetchImpl: fetchWith(200), ...o })

test('every check returns 200: allOk, and the models Grótta offers come back for picking', async () => {
  const r = await run()
  assert.deepEqual(states(r), { entra: 'ok', service: 'ok', grotta: 'ok', signin: 'ok', api: 'ok', blob: 'ok' })
  assert.equal(r.allOk, true)
  assert.deepEqual(r.checks.find((c) => c.id === 'grotta').models, ['qwen3.8-flash-next', 'other'])
})

test('a wrong Grótta key fails only that check', async () => {
  const r = await run({ input: input({ baseURL: 'https://grotta.test/', apiKey: 'wrong' }) })
  assert.equal(states(r).grotta, 'fail')
  assert.equal(r.checks.find((c) => c.id === 'grotta').status, 401)
  assert.equal(r.allOk, false)
})

test('a model Grótta does not offer is refused, with the ones it does', async () => {
  const r = await run({ input: input({ baseURL: 'https://grotta.test/', apiKey: KEY, model: 'gone-model' }) })
  const g = r.checks.find((c) => c.id === 'grotta')
  assert.equal(g.state, 'fail')
  assert.match(g.detail, /does not offer the model gone-model/)
  assert.deepEqual(g.models, ['qwen3.8-flash-next', 'other'])
})

test('no Grótta key at all is a failure, not a pass', async () => {
  const r = await run({ input: input({ baseURL: 'https://grotta.test/' }) })
  assert.equal(states(r).grotta, 'fail')
})

test('unknown tenant: sign-in and service checks are skipped, nothing passes by default', async () => {
  const r = await run({ fetchImpl: fetchWith(400) })
  assert.deepEqual(states(r), { entra: 'fail', service: 'ok', grotta: 'ok', signin: 'skipped', api: 'skipped', blob: 'skipped' })
  assert.equal(r.allOk, false)
})

test('artifact service down: service, api and blob are not ok', async () => {
  const dead = { ...input(), artifacts: { ...input().artifacts, url: 'http://127.0.0.1:9' } }
  const r = await run({ input: dead })
  assert.equal(states(r).service, 'fail')
  assert.equal(states(r).api, 'skipped')
  assert.equal(states(r).blob, 'skipped')
})

test('a token the service refuses fails api and blob', async () => {
  const r = await run({ getToken: async () => 'not-a-token' })
  assert.equal(states(r).api, 'fail')
  assert.equal(r.checks.find((c) => c.id === 'blob').status, 401)
})

test('pending sign-in is reported with the code to enter', async () => {
  class Pending extends Error {}
  const getToken = Object.assign(async () => { throw new Pending('sign in') }, { flowState: () => ({ userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin', done: false }) })
  const r = await run({ getToken, isNotSignedIn: (e) => e instanceof Pending })
  assert.equal(states(r).signin, 'pending')
  assert.deepEqual(r.signIn, { userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin' })
  assert.equal(r.allOk, false)
})

test('input validation: https only, GUIDs, endpoint normalised, empty key means keep the stored one', () => {
  assert.throws(() => readInput({ artifacts: { url: 'http://x', tenantId: 'a', clientId: 'b', apiClientId: 'c' } }), InputError)
  assert.throws(() => readInput({ grotta: { baseURL: 'http://grotta.example' } }), /Grótta endpoint must be an https address/)
  const ok = readInput({ artifacts: { url: ' https://artifacts.example.is/ ', tenantId: TENANT.toUpperCase(), clientId: TENANT, apiClientId: TENANT }, grotta: { baseURL: 'https://grotta.example/api/v1', apiKey: '  k  ', model: ' m ' } })
  assert.equal(ok.artifacts.url, 'https://artifacts.example.is')
  assert.equal(ok.artifacts.tenantId, TENANT)
  assert.deepEqual(ok.grotta, { baseURL: 'https://grotta.example/api/v1/', apiKey: 'k', model: 'm' })
  assert.deepEqual(readInput({ grotta: { baseURL: 'https://g.example/v1/', apiKey: '' } }).grotta, { baseURL: 'https://g.example/v1/' })
  assert.throws(() => readInput({ artifacts: input().artifacts, scope: 'all' }), /Grótta endpoint is required/)
})
