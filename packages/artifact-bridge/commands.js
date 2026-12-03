/**
 * The /artifact command: the one door from the Artifact tab to the sharing service.
 *
 * It is a human command, not an agent tool, so the model cannot publish or share anything. The tab sends
 * one JSON object after the command name, for example:
 *   /artifact {"op":"share","path":"board.html","acl":[{"type":"user","id":"<guid>","role":"viewer"}]}
 * The path can also name a folder with an index.html.
 *
 * Legacy sharing outcomes also update <workspace>/.grotta/last-result.json. Sidebar opens return
 * the validated path directly in their own command response without using that cache.
 */
import path from 'node:path'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { ArtifactRequestError, resolveArtifact } from './present.js'
import { writeFolderPreview } from './folder.js'
import { isCatalogPath, rememberLocalArtifact, rememberSharedThread } from './catalog.js'
import { ServiceError, createServiceClient } from './sharing/client.js'
import { createDevDirectory, createDevTokenProvider } from './sharing/tokens.js'
import { createEntraTokenProvider, createFileTokenStore, createGraphDirectory } from './sharing/entra.js'
import { createSharing, writeCacheJson } from './sharing/engine.js'
import { SettingsError, loadSettings, settingsPath } from './sharing/settings.js'

const OPS = new Set(['share', 'access', 'stop', 'open', 'shared-open', 'local-open', 'refresh', 'signin', 'signout', 'preview'])
const MAX_INPUT = 64 * 1024

class InputError extends Error {
  constructor(message, op) { super(message); this.op = op }
}
const SIDEBAR_OPS = new Set(['local-open', 'shared-open'])
const pathResult = (path) => ({ kind: 'success', text: 'ARTIFACT-PATH ' + JSON.stringify(path) })

export function parseArtifactInput(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (text === '' || text.length > MAX_INPUT) throw new InputError('Expected /artifact followed by a JSON object, for example {"op":"refresh"}')
  let value
  try { value = JSON.parse(text) } catch { throw new InputError('The input after /artifact must be a JSON object') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('The input after /artifact must be a JSON object')
  if (!OPS.has(value.op)) throw new InputError('"op" must be one of: ' + [...OPS].join(', '))
  if (SIDEBAR_OPS.has(value.op)) {
    if (value.op === 'local-open' && typeof value.path !== 'string') throw new InputError('"path" is required', value.op)
    if (value.op === 'shared-open' && (typeof value.id !== 'string' || !/^a[A-Za-z0-9_-]{16}$/.test(value.id))) throw new InputError('That is not an artifact id', value.op)
    return value
  }
  if (value.op === 'access' && Object.hasOwn(value, 'id')) {
    if (Object.hasOwn(value, 'path')) throw new InputError('Use either "path" or "id" to change access, not both')
    if (typeof value.id !== 'string' || !/^a[A-Za-z0-9_-]{16}$/.test(value.id)) throw new InputError('That is not an artifact id')
  } else if (!['refresh', 'open', 'signin', 'signout'].includes(value.op) && typeof value.path !== 'string') throw new InputError('"path" is required')
  if (value.op === 'open' && typeof value.id !== 'string') throw new InputError('"id" is required')
  if (value.scope !== undefined && value.scope !== 'private' && value.scope !== 'org') throw new InputError('"scope" must be "private" or "org"')
  if (value.acl !== undefined && !Array.isArray(value.acl)) throw new InputError('"acl" must be an array')
  return value
}

function describeAccess(scope, shares) {
  if (scope === 'org') return 'everyone in the company can view it'
  if (shares > 0) return 'shared with ' + shares + (shares === 1 ? ' person or group' : ' people or groups')
  return 'only you can see it'
}

const GRAPH_SCOPES = ['https://graph.microsoft.com/User.ReadBasic.All', 'https://graph.microsoft.com/Group.Read.All']
// One provider per Entra configuration for the life of the app, so a sign-in started by one click
// (and polled in the background) is still there for the next.
const entraProviders = new Map()

/** Token source and people picker for the configured mode. */
export function backendFor(config, { fetchImpl = fetch, entra = {} } = {}) {
  if (config.mode === 'dev') {
    return {
      getToken: createDevTokenProvider({ baseUrl: config.url, user: config.user, fetchImpl }),
      directory: createDevDirectory({ baseUrl: config.url, fetchImpl }),
    }
  }
  const key = JSON.stringify([config.tenantId, config.clientId, config.apiClientId, config.people])
  let getToken = entraProviders.get(key)
  if (!getToken) {
    getToken = createEntraTokenProvider({
      tenantId: config.tenantId, clientId: config.clientId, apiClientId: config.apiClientId,
      store: createFileTokenStore(entra.tokensFile ?? path.join(path.dirname(settingsPath()), 'artifact-sharing.tokens.json')),
      graphScopes: config.people ? GRAPH_SCOPES : [], authority: entra.authority, sleep: entra.sleep,
    })
    entraProviders.set(key, getToken)
  }
  return {
    getToken,
    directory: config.people ? createGraphDirectory({ getGraphToken: () => getToken.graph() }) : undefined,
  }
}

/** One links file per workspace, kept next to the settings file where the model cannot write. */
export async function linksFileFor(cwd, linksDir = path.join(path.dirname(settingsPath()), 'artifact-links')) {
  let real = cwd
  try { real = await realpath(cwd) } catch { /* use the path as given */ }
  return path.join(linksDir, createHash('sha256').update(real).digest('hex').slice(0, 32) + '.json')
}

/**
 * @param {{ rawInput: string, cwd: string, linksDir?: string, settings?: () => Promise<object>, fetchImpl?: typeof fetch }} request
 * @returns {Promise<{ kind: 'success' | 'error', text: string }>}
 */
export async function runArtifactCommand({ rawInput, cwd, sessionId, linksDir, settings = loadSettings, fetchImpl = fetch, entra }) {
  let input = { op: 'unknown' }
  let outcome
  try {
    input = parseArtifactInput(rawInput)
    if (input.op === 'local-open') {
      const info = await resolveArtifact({ cwd, input: input.path })
      if (!isCatalogPath(info.path)) throw new InputError('Choose a local artifact outside the Grótta cache')
      if (info.kind === 'folder') await writeFolderPreview({ cwd, input: info.path, files: info.files })
      await rememberLocalArtifact(cwd, info, { preserveTitle: true, sessionId }).catch(() => {})
      return pathResult(info.path)
    }
    if (input.op === 'preview') {
      const folder = await resolveArtifact({ cwd, input: input.path })
      if (folder.kind !== 'folder') throw new InputError('The artifact is no longer a folder')
      if (/^\.grotta\/shared(?:\/|$)/i.test(folder.path)) throw new InputError('Use Get latest for a shared artifact')
      await writeFolderPreview({ cwd, input: input.path, files: folder.files, canonicalPath: folder.path })
      return { kind: 'success', text: 'Refreshed the local folder preview.' }
    }
    const config = await settings()
    const { getToken, directory } = backendFor(config, { fetchImpl, entra })
    const client = createServiceClient({ baseUrl: config.url, getToken, fetchImpl })
    const sharing = createSharing({
      cwd, client, identity: getToken.identity, directory, linksFile: await linksFileFor(cwd, linksDir),
    })
    if (input.op === 'shared-open') {
      const opened = await sharing.open({ id: input.id })
      await rememberSharedThread(cwd, opened.id, { sessionId }).catch(() => {})
      return pathResult(opened.path)
    }
    outcome = await perform(input, { sharing, getToken })
    if (outcome.kind === 'success' && (input.op === 'share' || input.op === 'open')) {
      await rememberSharedThread(cwd, outcome.data.id, { sessionId, sourcePath: input.op === 'share' ? outcome.data.path : undefined }).catch(() => {})
    }
  } catch (error) {
    let text
    if (error instanceof InputError || error instanceof SettingsError || error instanceof ArtifactRequestError || error instanceof ServiceError) text = error.message
    else text = 'Sharing failed unexpectedly.'
    outcome = { kind: 'error', text }
    if (error instanceof InputError && SIDEBAR_OPS.has(error.op)) return outcome
  }
  if (SIDEBAR_OPS.has(input.op)) return outcome
  try {
    await writeCacheJson(cwd, 'last-result.json', { at: new Date().toISOString(), op: input.op, path: input.path, id: input.id, ok: outcome.kind === 'success', text: outcome.text, data: outcome.data })
  } catch { /* the transcript text still carries the outcome */ }
  return { kind: outcome.kind, text: outcome.text }
}

async function perform(input, { sharing, getToken }) {
  switch (input.op) {
    case 'share': {
      const r = await sharing.share({ path: input.path, name: input.name, scope: input.scope, acl: input.acl })
      return { kind: 'success', text: (r.created ? 'Shared "' : 'Updated "') + r.name + '" (version ' + r.version + '): ' + describeAccess(r.scope, r.shares) + '.', data: r }
    }
    case 'access': {
      const r = await sharing.setAccess({ path: input.path, id: input.id, scope: input.scope, acl: input.acl })
      return { kind: 'success', text: 'Sharing for "' + r.name + '" updated: ' + describeAccess(r.scope, r.shares) + '.', data: r }
    }
    case 'stop': {
      const r = await sharing.stopSharing({ path: input.path })
      return { kind: 'success', text: 'Stopped sharing "' + r.name + '" and deleted it from the service.', data: r }
    }
    case 'open': {
      const r = await sharing.open({ id: input.id })
      return { kind: 'success', text: 'Opened "' + r.name + '" shared by ' + (r.owner?.name ?? 'someone') + ' (version ' + r.version + ').', data: r }
    }
    case 'signin': {
      await getToken()
      const who = typeof getToken.identity === 'function' ? getToken.identity() : null
      return { kind: 'success', text: 'Signed in' + (who && (who.name || who.upn) ? ' as ' + (who.name || who.upn) : '') + '.' }
    }
    case 'signout': {
      if (typeof getToken.signOut === 'function') await getToken.signOut()
      return { kind: 'success', text: 'Signed out of artifact sharing.' }
    }
    default: {
      const s = await sharing.sync()
      return { kind: 'success', text: 'Refreshed sharing: ' + s.mine.length + ' yours, ' + s.shared.length + ' shared with you.', data: { mine: s.mine.length, shared: s.shared.length } }
    }
  }
}

/** Register /artifact on the command service. Called from index.js inside ctx.inject(['commands']). */
export function registerArtifactCommand(commandCtx, workingDirectory, deps = {}) {
  commandCtx.commands.register({
    name: 'artifact',
    description: 'Open and share workspace artifacts',
    input: { hint: '{"op":"refresh"}' },
    handler: async ({ agent, rawInput, signal }) => {
      const cwd = await workingDirectory.ensure(agent, signal)
      return runArtifactCommand({ rawInput, cwd, ...deps, sessionId: agent.session?.id })
    },
  })
}
