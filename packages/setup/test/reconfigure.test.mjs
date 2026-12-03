// Reconfiguration, not just the happy path: each part is checked and saved on its own, against a
// real artifact service (the dev server), a stand-in Grótta, and a real monitor. Only Microsoft's
// tenant document and the work-account token source are stand-ins.
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSetupHandler } from '../handler.js'
import { createMonitor } from '../monitor.js'
import { runChecks } from '../checks.js'
import { startDevServer } from '../../../services/artifact-service/src/dev-server.js'
import { createDevTokenProvider } from '../../artifact-bridge/sharing/tokens.js'

const TENANT = '11111111-2222-4333-8444-555555555555'
const OTHER_TENANT = '99999999-2222-4333-8444-555555555555'
const GOOD_KEY = 'good-key', NEW_KEY = 'new-key'
let service, grotta, grottaUrl, server, base
let validKeys, signedIn, signOuts, tenantUp
// The machine's stored state, as the host keeps it.
let saved, key, validated
let monitor

before(async () => {
  service = await startDevServer({ dataDir: await mkdtemp(path.join(tmpdir(), 'origo-reconf-')) })
  grotta = http.createServer((req, res) => {
    const ok = req.url === '/api/v1/models' && validKeys.has(String(req.headers.authorization).replace(/^Bearer /, ''))
    res.writeHead(ok ? 200 : 401).end('{}')
  })
  await new Promise((r) => grotta.listen(0, '127.0.0.1', r))
  grottaUrl = `http://127.0.0.1:${grotta.address().port}/api/v1/`

  // Only these two are stand-ins: Microsoft's tenant document, and the work-account sign-in.
  // The forms accept https only; https://artifacts.test is routed to the local dev service.
  const fetchImpl = (url, init) => String(url).startsWith('https://login.microsoftonline.com/')
    ? Promise.resolve(new Response('{}', { status: tenantUp && String(url).includes(TENANT) ? 200 : 400 }))
    : fetch(String(url).replace('https://artifacts.test', serviceUrl()), init)
  class NotSignedIn extends Error {}
  const tokenSourceFor = () => Object.assign(
    async () => { if (!signedIn) throw new NotSignedIn(); return createDevTokenProvider({ baseUrl: serviceUrl(), user: 'alice' })() },
    { flowState: () => ({ userCode: 'CODE-1', verificationUri: 'https://microsoft.com/devicelogin' }), signOut: async () => { signedIn = false } })
  const isNotSignedIn = (e) => e instanceof NotSignedIn

  // Stand-in for the host's provider test: typed key once, else the stored one; Bearer, as pi-ai sends it.
  const grottaCheck = async (draft) => {
    const use = (draft && draft.apiKey) || key
    if (!use) return { status: 401, detail: 'no API key stored' }
    return { status: (await fetch(grottaUrl + 'models', { headers: { authorization: 'Bearer ' + use } })).status }
  }
  monitor = createMonitor({
    check: async () => saved
      ? { configured: true, artifacts: saved, ...(await runChecks({ input: { artifacts: saved }, grottaCheck, getToken: tokenSourceFor(saved), isNotSignedIn, fetchImpl })) }
      : { configured: false, allOk: false, checks: [] },
    isValidated: async () => validated, markValidated: async () => { validated = true }, intervalMs: 0,
  })
  const handler = createSetupHandler({
    token: 't', origin: () => base, grottaCheck, tokenSourceFor, isNotSignedIn, fetchImpl,
    readState: async () => ({ artifacts: saved, hasKey: Boolean(key) }),
    save: async (input) => { if (input.artifacts) saved = input.artifacts; if (input.grotta && input.grotta.apiKey) key = input.grotta.apiKey },
    makeDefault: async () => ({}),
    monitor,
    account: {
      status: async () => ({ configured: Boolean(saved), signedIn: Boolean(saved) && signedIn }),
      signIn: async () => (signedIn ? { configured: true, signedIn: true } : { configured: true, signedIn: false, signIn: { userCode: 'CODE-1' } }),
      signOut: async () => { signOuts++; signedIn = false; return monitor.refresh() },
    },
    forgetKey: async () => { key = undefined; return monitor.refresh() },
    reset: async () => { saved = undefined; key = undefined; signedIn = false; validated = false; monitor.invalidate(); return monitor.refresh() },
  })
  server = http.createServer((q, s) => handler(q, s))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.close(); grotta.close(); service.close?.() })

const serviceUrl = () => service.url || `http://127.0.0.1:${service.port}`
const conn = (tenantId = TENANT) => ({ url: 'https://artifacts.test', tenantId, clientId: TENANT, apiClientId: TENANT })
const call = async (method, route, json) => {
  const r = await fetch(base + '/origo-setup' + route, { method, headers: { 'x-origo-setup-token': 't', ...(json ? { 'content-type': 'application/json' } : {}) }, body: json && JSON.stringify(json) })
  return { status: r.status, data: await r.json() }
}

beforeEach(async () => {
  validKeys = new Set([GOOD_KEY]); signedIn = true; signOuts = 0; tenantUp = true
  saved = { url: serviceUrl(), tenantId: TENANT, clientId: TENANT, apiClientId: TENANT, people: false }
  key = GOOD_KEY; validated = true
  await monitor.start() // as the host does at launch: reads the machine's validated record
})

const states = (checks) => Object.fromEntries(checks.map((c) => [c.id, c.state]))

test('the Grótta key can be replaced while the artifact service is down', async () => {
  saved = { ...saved, url: 'http://127.0.0.1:9' } // the saved service is unreachable
  validKeys.add(NEW_KEY)
  const r = await call('POST', '/save', { grotta: { baseURL: 'https://grotta.test/', apiKey: NEW_KEY } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.data.checks.map((c) => c.id), ['grotta'], 'only the Grótta check runs')
  assert.equal(key, NEW_KEY)
  assert.equal(r.data.status.health.allOk, false, 'the monitor still reports the service problem')
})

test('a key Grótta refuses is never saved', async () => {
  const r = await call('POST', '/save', { grotta: { baseURL: 'https://grotta.test/', apiKey: 'revoked' } })
  assert.equal(r.status, 409)
  assert.equal(key, GOOD_KEY)
})

test('the artifact connection can be changed while Grótta is down, without touching the key', async () => {
  validKeys.clear() // Grótta refuses everything
  const r = await call('POST', '/save', { artifacts: { ...conn(), people: true } })
  assert.equal(r.status, 200, JSON.stringify(r.data.checks))
  assert.deepEqual(states(r.data.checks), { entra: 'ok', service: 'ok', signin: 'ok', api: 'ok', blob: 'ok' }, 'real service, real blob probe; no Grótta check')
  assert.equal(saved.url, 'https://artifacts.test')
  assert.equal(saved.people, true)
  assert.equal(key, GOOD_KEY, 'the key is untouched')
  assert.equal(states(r.data.status.health.checks).grotta, 'fail', 'and the Grótta outage is still reported')
})

test('a wrong tenant is refused and the old connection stays', async () => {
  const before = saved
  const r = await call('POST', '/save', { artifacts: conn(OTHER_TENANT) })
  assert.equal(r.status, 409)
  assert.equal(states(r.data.checks).entra, 'fail')
  assert.equal(saved, before)
})

test('saving a connection that needs a fresh sign-in returns the code and saves nothing', async () => {
  signedIn = false
  const r = await call('POST', '/save', { artifacts: conn() })
  assert.equal(r.status, 409)
  assert.equal(states(r.data.checks).signin, 'pending')
  assert.equal(r.data.signIn.userCode, 'CODE-1')
})

test('sign out, then sign in again', async () => {
  assert.equal((await call('GET', '/account')).data.signedIn, true)
  const out = await call('POST', '/signout')
  assert.equal(signOuts, 1)
  assert.equal(states(out.data.health.checks).signin, 'pending', 'the monitor now asks for a sign-in')
  assert.equal(out.data.validatedOnce, true, 'signing out never brings the blocking gate back')
  assert.equal((await call('POST', '/signin')).data.signIn.userCode, 'CODE-1')
  signedIn = true
  assert.equal((await call('POST', '/signin')).data.signedIn, true)
  assert.equal((await call('POST', '/recheck')).data.health.allOk, true)
})

test('forgetting the key is reported, not blocking', async () => {
  const r = await call('POST', '/forget-key')
  assert.equal(key, undefined)
  assert.equal(states(r.data.health.checks).grotta, 'fail')
  assert.equal(r.data.validatedOnce, true)
  assert.equal(r.data.problems.find((p) => p.id === 'grotta').problem, 'No Grótta API key is stored.')
  assert.match(r.data.problems.find((p) => p.id === 'grotta').user, /Settings → Models → Grótta/)
})

test('reset brings the first-run gate back until everything passes again', async () => {
  const r = await call('POST', '/reset')
  assert.equal(r.data.validatedOnce, false)
  assert.equal(r.data.health.configured, false)
  // First-run save needs both parts (scope all); a key alone is not enough to open the gate.
  const keyOnly = await call('POST', '/save', { grotta: { baseURL: 'https://grotta.test/', apiKey: GOOD_KEY }, scope: 'all' })
  assert.equal(keyOnly.status, 400)
  saved = undefined
  const both = await call('POST', '/check', { artifacts: conn(), grotta: { baseURL: 'https://grotta.test/', apiKey: GOOD_KEY }, scope: 'all' })
  assert.deepEqual(both.data.checks.map((c) => c.id), ['entra', 'service', 'grotta', 'signin', 'api', 'blob'])
})

test('first run with no key typed and none stored is refused', async () => {
  key = undefined
  const r = await call('POST', '/check', { artifacts: conn(), grotta: { baseURL: 'https://grotta.test/' }, scope: 'all' })
  assert.equal(states(r.data.checks).grotta, 'fail')
  assert.equal(r.data.allOk, false)
})

test('a re-check requested during a running check reflects the newer state', async () => {
  const first = call('POST', '/recheck')
  validKeys.clear()
  const second = await call('POST', '/recheck')
  await first
  assert.equal(states(second.data.health.checks).grotta, 'fail')
})

test('an empty form is refused with a reason', async () => {
  const r = await call('POST', '/check', {})
  assert.equal(r.status, 400)
  assert.match(r.data.error, /artifact connection details or the Grótta model details/)
})
