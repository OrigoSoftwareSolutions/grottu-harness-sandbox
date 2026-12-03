// Gate-then-report: validated once on the first full pass, then failures are reported (never
// blocking), and the agent is told once per change of what is failing, and once on recovery.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMonitor, createNotifier } from '../monitor.js'
import { explain } from '../checks.js'

const ok = (id) => ({ id, label: id, state: 'ok', status: 200 })
const fail = (id, status, detail) => ({ id, label: id, state: 'fail', status, detail: detail || 'HTTP ' + status })
const ALL = ['entra', 'service', 'grotta', 'signin', 'api', 'blob']
const healthy = () => ({ configured: true, allOk: true, artifacts: { url: 'https://artifacts.example.is' }, checks: ALL.map(ok) })
const broken = (...failing) => ({ configured: true, allOk: false, artifacts: { url: 'https://artifacts.example.is' }, checks: ALL.map((id) => failing.find((f) => f.id === id) || ok(id)) })

function harness(initiallyValidated = false) {
  let next = healthy()
  let marked = 0
  const monitor = createMonitor({
    check: async () => next,
    isValidated: async () => initiallyValidated,
    markValidated: async () => { marked++ },
    intervalMs: 0,
    now: () => new Date('2026-12-03T12:00:00Z'),
  })
  return { monitor, set: (h) => { next = h }, marked: () => marked }
}

test('blocks until the first full pass, then is validated for good', async () => {
  const t = harness(false)
  t.set(broken(fail('blob', 503)))
  await t.monitor.start(); await t.monitor.refresh()
  assert.equal(t.monitor.snapshot().validatedOnce, false)
  t.set(healthy()); await t.monitor.refresh()
  assert.equal(t.monitor.snapshot().validatedOnce, true)
  assert.equal(t.marked(), 1)
  t.set(broken(fail('service', 0, 'could not connect'))); await t.monitor.refresh()
  const s = t.monitor.snapshot()
  assert.equal(s.validatedOnce, true, 'a later failure does not undo the validation')
  assert.equal(s.problems.length, 1)
  assert.match(s.problems[0].problem, /artifacts\.example\.is is not answering \(could not connect\)/)
  assert.equal(t.marked(), 1)
})

test('the agent is told once per change, and once on recovery', async () => {
  const t = harness(true)
  const notifier = createNotifier(t.monitor)
  const session = {}
  await t.monitor.start(); await t.monitor.refresh()
  assert.equal(notifier.noticeFor(session), null, 'healthy from the start: nothing to say')

  t.set(broken(fail('grotta', 401))); await t.monitor.refresh()
  const first = notifier.noticeFor(session)
  assert.match(first.summary, /Connection problem: grotta/)
  assert.match(first.text, /Grótta rejected the API key \(HTTP 401\)/)
  assert.match(first.text, /What the user should do: Enter a valid Grótta API key/)
  assert.match(first.text, /Do not retry the affected operations/)
  assert.equal(notifier.noticeFor(session), null, 'same failure: no repeat')
  await t.monitor.refresh()
  assert.equal(notifier.noticeFor(session), null, 'same failure after a re-check: no repeat')

  t.set(broken(fail('grotta', 401), fail('blob', 503))); await t.monitor.refresh()
  assert.match(notifier.noticeFor(session).text, /cannot use its blob storage \(HTTP 503\)/, 'a new failure is told')

  t.set(healthy()); await t.monitor.refresh()
  assert.match(notifier.noticeFor(session).text, /Every connection is working again/)
  assert.equal(notifier.noticeFor(session), null)

  assert.notEqual(notifier.noticeFor({}), undefined, 'each session keeps its own record')
})

test('nothing is told to agents before the first full pass (the gate is up then)', async () => {
  const t = harness(false)
  t.set(broken(fail('entra', 400)))
  await t.monitor.start(); await t.monitor.refresh()
  assert.equal(createNotifier(t.monitor).noticeFor({}), null)
})

test('explanations: auth vs outage, pending sign-in carries the code, skipped checks are left out', () => {
  const out = explain([
    fail('grotta', 0, 'timed out'),
    { id: 'signin', label: 'signin', state: 'pending' },
    { id: 'api', label: 'api', state: 'skipped' },
    fail('api', 403),
  ], {}, { userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin' })
  assert.deepEqual(out.map((e) => e.id), ['grotta', 'signin', 'api'])
  assert.match(out[0].problem, /not answering \(timed out\)/)
  assert.match(out[1].user, /ABCD-1234/)
  assert.match(out[2].user, /assign you to the "Grótta Artifacts API"/)
})

test('invalidate returns to first run: the gate blocks until the next full pass', async () => {
  const t = harness(true)
  await t.monitor.start(); await t.monitor.refresh()
  assert.equal(t.monitor.snapshot().validatedOnce, true)
  t.monitor.invalidate()
  assert.equal(t.monitor.snapshot().validatedOnce, false)
  assert.equal(t.monitor.snapshot().health, null)
  await t.monitor.refresh()
  assert.equal(t.monitor.snapshot().validatedOnce, true, 'healthy again: validated again')
})
