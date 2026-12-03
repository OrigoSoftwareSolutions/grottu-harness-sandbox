/**
 * compaction-no-switch: DSH's stock compaction-basic engine minus the model-switch check.
 *
 * Stock behaviour with `auto: true` registers four listeners: between-step pressure compaction,
 * a prepended `agent/request` listener that compacts before a request is routed to a different
 * model (MODEL_SWITCH_COMPACTION_FAILED comes from there), overflow recovery, and bookkeeping.
 * This subclass registers the same listeners except the model-switch one. Everything else
 * (config, summarizer, /compact, retention, policies) is inherited unchanged.
 *
 * It relies on two internals of @deepseek-ai/dsh-compaction-basic 0.2.x: the private
 * `_registerAutomaticCompaction()` method and the engine's private bookkeeping maps. If a DSH
 * update renames them, the guard below throws at load time instead of silently misbehaving.
 */
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dshPackageCandidates } from './locate.js'

/**
 * Load one of DSH's own packages. A bundle linked from a local folder cannot resolve it by name
 * (Node resolves from the real path), so fall back to the installed package files the host
 * process knows about. Both routes reach the same installed code; nothing is copied.
 */
async function loadDsh(packageName) {
  const problems = []
  try {
    return await import('@deepseek-ai/' + packageName)
  } catch (error) {
    problems.push('by name: ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
  }
  const candidates = dshPackageCandidates(
    { env: process.env, resourcesPath: process.resourcesPath, execPath: process.execPath },
    packageName,
    'lib/index.js',
  )
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      return await import(pathToFileURL(file).href)
    } catch (error) {
      problems.push(file + ': ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
    }
  }
  throw new Error('compaction-no-switch could not load @deepseek-ai/' + packageName + ' (' + problems.join('; ') + ')')
}

const { BasicCompactionEngine } = await loadDsh('dsh-compaction-basic')
const { CONTEXT_WINDOW_EXCEEDED_CODE } = await loadDsh('dsh-llm')

if (typeof BasicCompactionEngine?.prototype?._registerAutomaticCompaction !== 'function') {
  throw new Error(
    'compaction-no-switch: this DSH version no longer has BasicCompactionEngine._registerAutomaticCompaction; '
    + 'remove @origo/compaction-no-switch from the profile bundles to fall back to the stock engine.',
  )
}

/** The exact provider/model durably routed for the latest request, if any. */
function routedTarget(session) {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

class NoSwitchCompactionEngine extends BasicCompactionEngine {
  /**
   * Same as the stock method, without the `agent/request` model-switch listener.
   * Runs from the base constructor, so it must not use fields declared on this subclass.
   */
  _registerAutomaticCompaction() {
    const { ctx } = this
    const logResult = (result, trigger) => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (!signal.aborted) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error) {
          if (error?.constructor?.name === 'TargetPressureConfigError') {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // Intentionally no 'agent/request' listener: switching models never triggers compaction here.

    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const override = this.config.modelPolicies.find(
        (policy) => policy.provider === target.provider && policy.model === target.model,
      )
      const maxOverflowRetries = override?.maxOverflowRetries ?? this.config.maxOverflowRetries
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails; that durable reduction is
        // enough proof to retry. Cancellation still wins.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }
}

export { NoSwitchCompactionEngine, NoSwitchCompactionEngine as default }
