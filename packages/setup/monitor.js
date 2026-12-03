/**
 * Connection monitoring for @origo/setup: the host owns the checks, so the gate, the banner and
 * the agent all see the same answer.
 *
 * createMonitor   runs the checks at start and on an interval, keeps the latest result, and
 *                 records "validated once" the first time every check passes. From then on the
 *                 harness never blocks again; failures are reported instead.
 * createNotifier  decides, per agent session, when the agent gets a notice: when the set of
 *                 failing connections changes, and once when they all recover. Never repeats.
 *
 * Pure apart from the injected functions, so it is unit-tested.
 */
import { agentNotice, explain } from './checks.js'

/**
 * @param {{ check: () => Promise<object>, isValidated: () => Promise<boolean>, markValidated: () => Promise<void>,
 *           intervalMs: number, now?: () => Date, setTimer?: typeof setInterval, clearTimer?: typeof clearInterval,
 *           onError?: (e: unknown) => void }} o
 */
export function createMonitor({ check, isValidated, markValidated, intervalMs, now = () => new Date(), setTimer = setInterval, clearTimer = clearInterval, onError = () => {} }) {
  let validatedOnce = false
  let health = null
  let inflight = null
  let queued = null
  let timer = null

  async function runOnce() {
    try {
      const result = await check()
      if (result.configured && result.allOk && !validatedOnce) {
        await markValidated()
        validatedOnce = true
      }
      health = { ...result, checkedAt: now().toISOString() }
    } catch (error) {
      onError(error)
    }
    return snapshot()
  }

  /**
   * Run the checks. A call made while a run is in progress gets a fresh run after it, so a result
   * always reflects settings saved before the call (one queued run serves every waiting caller).
   */
  function refresh() {
    if (!inflight) {
      inflight = runOnce().finally(() => { inflight = null })
      return inflight
    }
    if (!queued) queued = inflight.then(() => { queued = null; return refresh() })
    return queued
  }

  function snapshot() {
    const explained = health ? explain(health.checks || [], health.artifacts, health.signIn) : []
    return { validatedOnce, health, problems: explained }
  }

  return {
    refresh,
    snapshot,
    async start() {
      try { validatedOnce = await isValidated() } catch { validatedOnce = false }
      void refresh()
      if (intervalMs > 0) timer = setTimer(() => { void refresh() }, intervalMs)
    },
    stop() { if (timer) clearTimer(timer); timer = null },
    /** Back to first-run: the gate blocks again until the next full pass. */
    invalidate() { validatedOnce = false; health = null },
  }
}

/**
 * @param {{ snapshot: () => ReturnType<ReturnType<typeof createMonitor>['snapshot']> }} monitor
 * @returns {{ noticeFor: (session: object) => { summary: string, text: string } | null }}
 */
export function createNotifier(monitor) {
  const told = new WeakMap() // session -> digest of the failures it was told about ('' = all fine)
  return {
    noticeFor(session) {
      const { validatedOnce, health, problems } = monitor.snapshot()
      // Before the first full pass the gate blocks the app, so there is nobody to tell.
      if (!validatedOnce || !health) return null
      const digest = health.configured === false ? 'not-configured' : problems.map((p) => p.id + ':' + p.problem).join('|')
      const previous = told.get(session)
      if (digest === '') {
        if (previous === undefined || previous === '') return null
        told.set(session, '')
        return agentNotice([], health.checkedAt)
      }
      if (previous === digest) return null
      told.set(session, digest)
      if (health.configured === false) {
        return agentNotice([{ label: 'Configuration', problem: 'The Grótta connection settings are missing on this machine.', agent: 'Artifact publishing and sharing are unavailable.', user: 'Open "Change settings" in the connection banner and enter the details from your administrator.' }], health.checkedAt)
      }
      return agentNotice(problems, health.checkedAt)
    },
  }
}
