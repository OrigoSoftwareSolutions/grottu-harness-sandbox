/**
 * Host half of @origo/setup: the connection gate, monitor and settings.
 *
 * Until the first time every check passes on this machine, the client gate covers the app.
 * After that it never blocks again: the host keeps checking (at launch and every
 * `recheckMinutes`) and reports failures instead, to the user through a banner and to the agent
 * through a notice on its next step, both saying what failed and what to do.
 *
 * Everything stays changeable afterwards, from the "Grótta connection" settings section: the
 * Grótta key and the artifact connection are each checked and saved on their own (a revoked key
 * can be replaced while the artifact service is down, and the other way round), the work account
 * can sign out and in, the key can be forgotten, and the whole machine can be reset to first run.
 *
 * Mounts /origo-setup on the harness's local web server and hands the page a per-launch secret
 * through the web server's index injection (owner only). Nothing here talks to a model, and no
 * storage or Azure secret is ever handled: blob access is proven through the artifact service's
 * signed-in health check.
 *
 * Grótta is an ordinary model provider of the harness (Settings → Models). Its endpoint, protocol
 * and key are read live from the harness's provider settings and tested with the harness's own
 * model discovery, the same test the Models page runs; nothing about Grótta is duplicated here.
 *
 * The first-run form creates that provider the way the Models page's "custom provider" card does
 * (same settings, same credential name) and makes it the default model. After that it is an
 * ordinary item on the Models page.
 *
 * Config (from @origo/harness's patch; all of it only pre-fills the form):
 *   grottaProvider, grottaDisplayName, grottaApi   route key, name and protocol of the provider
 *   grottaBaseUrl, grottaModel, knownModels         suggested endpoint and model, model sizes
 *   recheckMinutes  how often the connections are re-checked; 0 = only at launch
 */
import { randomBytes } from 'node:crypto'
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runChecks } from './checks.js'
import { createSetupHandler } from './handler.js'
import { createMonitor, createNotifier } from './monitor.js'

const { loadSettings, settingsPath } = await import('@origo/artifact-bridge/sharing/settings.js')
const { backendFor } = await import('@origo/artifact-bridge/commands.js')
const { NotSignedInError, createFileTokenStore } = await import('@origo/artifact-bridge/sharing/entra.js')
const { dshPackageCandidates } = await import('@origo/artifact-bridge/locate.js')

export const name = 'origo-setup'
export const inject = ['webServer', 'credentials', 'agents', 'llm', 'settings', 'agentDefaultModel']

const ROUTE = '/origo-setup'
const DEFAULTS = {
  grottaProvider: 'grotta',
  grottaDisplayName: 'Grótta',
  grottaApi: 'openai-completions',
  grottaBaseUrl: 'https://grotta.umsja.is/api/v1/',
  grottaModel: 'qwen3.8-flash-next',
  knownModels: [],
  providerSettingsNs: 'llm-pi-ai',
  recheckMinutes: 5,
}
const DISCOVERY_TIMEOUT_MS = 15_000

/** DSH's own message constructor, for agent notices. Missing it only disables the notices. */
async function loadCreateUserMessage() {
  try { return (await import('@deepseek-ai/dsh-llm')).createUserMessage } catch { /* not resolvable by name from the profile */ }
  for (const file of dshPackageCandidates({ env: process.env, resourcesPath: process.resourcesPath, execPath: process.execPath }, 'dsh-llm', 'lib/index.js')) {
    if (!existsSync(file)) continue
    try { return (await import(pathToFileURL(file).href)).createUserMessage } catch { /* try the next */ }
  }
  return undefined
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, file)
}

export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config || {}) }
  const token = randomBytes(32).toString('base64url')
  const intervalMs = Math.max(0, Number(options.recheckMinutes) || 0) * 60_000
  const profileDir = () => path.dirname(settingsPath())
  const markerFile = () => path.join(profileDir(), 'origo-setup.json')
  // The same token file the Artifact tab and the artifacts MCP server use: one sign-in for all.
  const tokenStore = () => createFileTokenStore(path.join(profileDir(), 'artifact-sharing.tokens.json'))
  const tokenSourceFor = (artifacts) => backendFor({ mode: 'entra', ...artifacts }).getToken
  const isNotSignedIn = (e) => e instanceof NotSignedInError

  /** The Grótta model provider as the harness currently has it (as set here or on the Models page). */
  function grottaRoute() {
    let entry
    try { entry = ctx.llm.listConfigurableProviders().find((e) => e.provider === options.grottaProvider) } catch { return undefined }
    if (!entry) return undefined
    let profile
    try {
      const descriptor = ctx.settings.describe({ redactSecrets: true }).find((d) => d.ns === entry.settingsNs)
      profile = (entry.settingsPath || []).reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), descriptor && descriptor.value)
    } catch { /* settings not readable */ }
    profile = profile && typeof profile === 'object' ? profile : {}
    return { provider: entry.provider, displayName: entry.displayName, settingsNs: entry.settingsNs, baseURL: profile.baseURL, api: profile.api, apiKeyEnv: profile.apiKeyEnv, models: Array.isArray(profile.models) ? profile.models.map((m) => m && m.id).filter(Boolean) : [] }
  }

  // The credential name the Models page gives a provider: GROTTA_API_KEY for "grotta".
  const keyRefFor = (provider) => provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY'

  async function credentialSet(ref) {
    if (!ref) return false
    try { const info = await ctx.credentials.describe(ref); if (info && typeof info.configured === 'boolean') return info.configured } catch { /* fall through */ }
    try { return Boolean((await ctx.credentials.resolve(ref))?.value) } catch { return false }
  }
  const keyConfigured = (route = grottaRoute()) => credentialSet(route ? route.apiKeyEnv : undefined)

  function defaultSelection() {
    try { return ctx.agentDefaultModel.currentSelection() } catch { return undefined }
  }

  // Models the endpoint advertised at the last successful check, by endpoint, for the profile a save writes.
  const discovered = new Map()

  async function discover(request) {
    try {
      const models = await ctx.llm.discoverModels(options.providerSettingsNs, request, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS))
      discovered.set(request.baseURL, models)
      return { status: 200, models: models.map((m) => m.id) }
    } catch (error) {
      const message = String(error && error.message || error)
      const answered = /answered (\d{3})/.exec(message)
      if (answered) return { status: Number(answered[1]), detail: 'HTTP ' + answered[1] }
      if (error && error.code === 'INVALID_CREDENTIAL') return { status: 401, detail: 'key refused' }
      return { status: 0, detail: /could not reach/.test(message) ? 'could not connect' : message.slice(0, 160) }
    }
  }

  /**
   * Test Grótta the way the Models page does ("fetch models": the harness's own model discovery).
   * With typed details, test those once without storing anything (a key left empty uses the stored
   * one). Without, test the Grótta provider as it is configured now.
   */
  async function grottaCheck(draft) {
    const route = grottaRoute()
    if (draft) {
      // An empty key field means "keep the stored key": the provider's, or one left under the
      // provider's credential name after the provider itself was removed on the Models page.
      let apiKey = draft.apiKey
      if (!apiKey) {
        const ref = (route && route.apiKeyEnv) || keyRefFor(options.grottaProvider)
        try { apiKey = (await ctx.credentials.resolve(ref))?.value || undefined } catch { apiKey = undefined }
        if (!apiKey) return { status: 401, detail: 'no API key stored' }
      }
      return discover({ ...(route ? { provider: route.provider } : {}), baseURL: draft.baseURL, api: options.grottaApi, apiKey })
    }
    if (!route) return { status: 404, detail: 'no Grótta model provider' }
    if (!route.baseURL) return { status: 404, detail: 'the Grótta provider has no endpoint' }
    if (!(await keyConfigured(route))) return { status: 401, detail: 'no API key stored' }
    return discover({ provider: route.provider, baseURL: route.baseURL, ...(route.api ? { api: route.api } : {}) })
  }

  /**
   * Create or update the "Grótta" model provider exactly as the Models page's custom-provider card
   * does (llm-pi-ai settings, providers.<route>), store its key, and make it the default model.
   */
  async function saveGrotta(draft, offered) {
    const provider = options.grottaProvider
    const route = grottaRoute()
    const keyRef = (route && route.apiKeyEnv) || keyRefFor(provider)
    const model = draft.model || (offered && offered.includes(options.grottaModel) ? options.grottaModel : offered && offered[0]) || options.grottaModel
    const meta = (discovered.get(draft.baseURL) || []).find((m) => m.id === model) || {}
    const known = (options.knownModels || []).find((m) => m.id === model) || {}
    const modelProfile = {
      id: model, name: meta.name || known.name || model,
      ...((meta.contextWindow || known.contextWindow) ? { contextWindow: meta.contextWindow || known.contextWindow } : {}),
      ...((meta.maxTokens || known.maxTokens) ? { maxTokens: meta.maxTokens || known.maxTokens } : {}),
      ...((meta.inputModalities || known.input) ? { input: meta.inputModalities || known.input } : {}),
    }
    // Keep models added on the Models page; put the chosen one first.
    const existing = route ? (ctx.settings.describe({ redactSecrets: true }).find((d) => d.ns === options.providerSettingsNs)?.value?.providers?.[provider]?.models || []) : []
    const models = [modelProfile, ...existing.filter((m) => m && m.id !== model)]
    const ops = route
      ? [
        { op: 'set', path: ['providers', provider, 'baseURL'], value: draft.baseURL },
        { op: 'set', path: ['providers', provider, 'apiKeyEnv'], value: keyRef },
        { op: 'set', path: ['providers', provider, 'models'], value: models },
      ]
      : [{ op: 'set', path: ['providers', provider], value: { displayName: options.grottaDisplayName, api: options.grottaApi, baseURL: draft.baseURL, apiKeyEnv: keyRef, models } }]
    await ctx.settings.mutate(options.providerSettingsNs, ops)
    if (draft.apiKey) await ctx.credentials.set(keyRef, draft.apiKey)
    await ctx.agentDefaultModel.saveSelection({ provider, model })
  }

  async function makeDefault() {
    const route = grottaRoute()
    if (!route || route.models.length === 0) return readState()
    const current = defaultSelection()
    const model = current && current.provider === route.provider && route.models.includes(current.model) ? current.model : route.models[0]
    await ctx.agentDefaultModel.saveSelection({ provider: route.provider, model })
    return readState()
  }

  async function savedArtifacts() {
    try {
      const s = await loadSettings()
      if (s.mode === 'entra') return { url: s.url, tenantId: s.tenantId, clientId: s.clientId, apiClientId: s.apiClientId, people: s.people }
    } catch { /* not configured */ }
    return undefined
  }

  async function readState() {
    const route = grottaRoute()
    const selection = defaultSelection()
    return {
      artifacts: await savedArtifacts(),
      hasKey: await keyConfigured(route),
      grotta: route ? { displayName: route.displayName, baseURL: route.baseURL || null, models: route.models } : null,
      grottaIsDefault: Boolean(route && selection && selection.provider === route.provider),
      defaultModel: selection ? { provider: selection.provider, model: selection.model } : null,
      grottaDefaults: { baseURL: options.grottaBaseUrl, model: options.grottaModel },
    }
  }

  /** Save only the parts given; each was checked on its own before this is called. */
  async function save(input) {
    if (input.artifacts) await writeJsonAtomic(settingsPath(), { mode: 'entra', ...input.artifacts })
    if (input.grotta) await saveGrotta(input.grotta, input.models)
  }

  // The saved settings and stored key, checked the same way the forms check typed values.
  async function checkSaved() {
    const artifacts = await savedArtifacts()
    if (!artifacts) return { configured: false, allOk: false, checks: [] }
    const outcome = await runChecks({
      input: { artifacts }, grottaCheck,
      getToken: tokenSourceFor(artifacts), isNotSignedIn,
    })
    return { configured: true, artifacts, ...outcome }
  }

  const monitor = createMonitor({
    check: checkSaved,
    isValidated: async () => { try { await access(markerFile()); return true } catch { return false } },
    markValidated: () => writeJsonAtomic(markerFile(), { validatedAt: new Date().toISOString() }),
    intervalMs,
    onError: (e) => ctx.logger?.warn?.('origo-setup: connection check failed to run: %s', e && e.message),
  })
  void monitor.start()
  ctx.effect(() => () => monitor.stop(), 'origo-setup: monitor')

  const account = {
    /** Who is signed in for the saved connection, without starting a sign-in. */
    async status() {
      const artifacts = await savedArtifacts()
      const stored = (await tokenStore().load()) || {}
      const matches = Boolean(artifacts && stored.refreshToken && stored.tenantId === artifacts.tenantId && stored.clientId === artifacts.clientId)
      return { configured: Boolean(artifacts), signedIn: matches, identity: matches ? stored.identity || null : null }
    },
    /** Sign in (or continue a sign-in): returns the code to enter until it completes. */
    async signIn() {
      const artifacts = await savedArtifacts()
      if (!artifacts) return { configured: false, signedIn: false }
      const getToken = tokenSourceFor(artifacts)
      try {
        await getToken()
        const identity = getToken.identity?.() || (await getToken.loadIdentity?.()) || null
        void monitor.refresh()
        return { configured: true, signedIn: true, identity }
      } catch (error) {
        if (!isNotSignedIn(error)) throw error
        const flow = getToken.flowState?.()
        return { configured: true, signedIn: false, signIn: flow && flow.userCode ? { userCode: flow.userCode, verificationUri: flow.verificationUri } : undefined, error: flow?.error }
      }
    },
    async signOut() {
      const artifacts = await savedArtifacts()
      if (artifacts) await tokenSourceFor(artifacts).signOut?.()
      await tokenStore().clear()
      return monitor.refresh()
    },
  }

  async function unsetKey() {
    const route = grottaRoute()
    if (route && route.apiKeyEnv) await ctx.credentials.unset(route.apiKeyEnv)
  }
  async function forgetKey() {
    await unsetKey()
    return monitor.refresh()
  }

  /** Back to first run on this machine: settings, key, sign-in and validation are all removed. */
  async function reset() {
    const artifacts = await savedArtifacts()
    if (artifacts) { try { await tokenSourceFor(artifacts).signOut?.() } catch { /* already gone */ } }
    await tokenStore().clear()
    await unsetKey()
    await rm(settingsPath(), { force: true })
    await rm(markerFile(), { force: true })
    monitor.invalidate()
    return monitor.refresh()
  }

  const handler = createSetupHandler({
    token,
    origin: () => { try { return ctx.webServer.getOrigin() } catch { return undefined } },
    grottaCheck,
    tokenSourceFor, isNotSignedIn, readState, save, makeDefault, monitor, account, forgetKey, reset,
  })
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler }), 'origo-setup: routes')

  // Only the machine's owner gets the secret; shared or remote viewers never see the gate.
  ctx.on('webserver/index-inject', (table, peer) => {
    if (peer && peer.principal && peer.principal.kind !== 'owner') return
    table.push({ kind: 'global', name: '__origoSetup', value: { token, base: ROUTE, pollMs: 60_000 } })
  })

  // Tell the agent, at the start of its next step, when the set of failing connections changes.
  const messageFactory = loadCreateUserMessage().then((create) => {
    if (create === undefined) ctx.logger?.warn?.('origo-setup: @deepseek-ai/dsh-llm not found; the agent will not get connection notices')
    return create
  })
  const notifier = createNotifier(monitor)
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const createUserMessage = await messageFactory
    if (createUserMessage === undefined) return decision
    const notice = notifier.noticeFor(agent.session)
    if (!notice) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({
      source: { kind: 'origo-connection', form: 'notice', summary: notice.summary },
      content: [{ type: 'text', text: notice.text }],
    })] }
  }, { prepend: true })
}
