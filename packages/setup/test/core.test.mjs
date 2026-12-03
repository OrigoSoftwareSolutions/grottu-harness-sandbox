// The pure part of client.js (between the <core> markers), run headlessly.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const core = source.slice(source.indexOf('// <core>'), source.indexOf('// </core>'))
const { parseTenantConfig, requestBody, gateMode, describeCheck, modelChoices } = new Function(core + '\nreturn { parseTenantConfig, requestBody, gateMode, describeCheck, modelChoices }')()

test('before the first full pass the gate blocks; after it, failures only show a banner', () => {
  const s = (validatedOnce, health) => ({ validatedOnce, health })
  // never validated: covered until every check passes
  assert.equal(gateMode(undefined), 'checking')
  assert.equal(gateMode(s(false, null)), 'checking')
  assert.equal(gateMode(s(false, { configured: false })), 'form')
  assert.equal(gateMode(s(false, { configured: true, allOk: false })), 'blocked')
  assert.equal(gateMode(s(false, { configured: true, allOk: 'yes' })), 'blocked')
  assert.equal(gateMode(s(false, { configured: true, allOk: true })), 'open')
  // validated once: never blocks again
  assert.equal(gateMode(s(true, null)), 'open')
  assert.equal(gateMode(s(true, { configured: true, allOk: true })), 'open')
  assert.equal(gateMode(s(true, { configured: true, allOk: false })), 'banner')
  assert.equal(gateMode(s(true, { configured: false, allOk: false })), 'banner')
})

test('a pasted tenant config fills the form (whole file or artifacts block)', () => {
  const whole = parseTenantConfig(JSON.stringify({ registry: 'x', artifacts: { url: ' https://a.example ', tenantId: 't', clientId: 'c', apiClientId: 'a', people: true } }))
  assert.deepEqual(whole.values, { url: 'https://a.example', tenantId: 't', clientId: 'c', apiClientId: 'a', people: true })
  assert.deepEqual(parseTenantConfig('{"url":"https://b"}').values, { url: 'https://b' })
  assert.ok(parseTenantConfig('not json').error)
  assert.ok(parseTenantConfig('{"registry":"x"}').error)
})

test('the Grótta part: an empty key field keeps the stored key (not sent); endpoint and model are sent', () => {
  const form = { url: 'u', tenantId: 't', clientId: 'c', apiClientId: 'a', people: false, grottaBaseUrl: ' https://g/v1/ ', grottaKey: '  ', grottaModel: ' m ' }
  assert.deepEqual(requestBody(form).grotta, { baseURL: 'https://g/v1/', model: 'm' })
  assert.equal(requestBody({ ...form, grottaKey: ' k ' }).grotta.apiKey, 'k')
})

test('model choices: what Grótta offered, keeping the current choice', () => {
  const checks = [{ id: 'grotta', models: ['a', 'b'] }]
  assert.deepEqual(modelChoices(checks, 'a'), ['a', 'b'])
  assert.deepEqual(modelChoices(checks, 'typed'), ['typed', 'a', 'b'])
  assert.deepEqual(modelChoices([], 'x'), ['x'])
})

test('check lines show the HTTP status', () => {
  assert.equal(describeCheck({ state: 'ok', status: 200 }), 'HTTP 200')
  assert.equal(describeCheck({ state: 'fail', status: 401, detail: 'HTTP 401' }), 'HTTP 401')
  assert.equal(describeCheck({ state: 'fail', status: 0, detail: 'could not connect' }), 'could not connect')
})

test('first-run forms ask for every check; the exported tenant config holds no key', () => {
  const form = { url: 'https://a', tenantId: 't', clientId: 'c', apiClientId: 'a', people: true, grottaBaseUrl: 'https://g/', grottaKey: 'secret', grottaModel: '' }
  assert.equal(requestBody(form, 'all').scope, 'all')
  assert.equal('scope' in requestBody(form), false)
  const { exportTenantConfig } = new Function(core + '\nreturn { exportTenantConfig }')()
  const text = exportTenantConfig({ ...form })
  assert.doesNotMatch(text, /secret/)
  assert.deepEqual(JSON.parse(text).artifacts, { url: 'https://a', tenantId: 't', clientId: 'c', apiClientId: 'a', people: true })
})
