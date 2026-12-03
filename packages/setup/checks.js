/**
 * The connection checks behind the setup dialog. Plain HTTP requests with fixed expectations:
 * a check passes only on HTTP 200. No interpretation, no retries beyond what the user triggers.
 *
 *   entra    GET  login.microsoftonline.com/<tenant>/v2.0/.well-known/openid-configuration
 *   service  GET  <artifact service>/healthz
 *   grotta   the harness's own "fetch models" test of the Grótta model provider (GET <endpoint>/models
 *            with the provider's key, exactly as the Models settings page tests it)
 *   signin   device-code sign-in with the client registration, for the API registration's scope
 *   api      GET  <artifact service>/v1/artifacts      with the signed-in token
 *   blob     GET  <artifact service>/v1/health         with the signed-in token (service writes, reads, deletes a blob)
 *
 * Pure apart from the injected fetch and token source, so it is tested without a network.
 */

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMEOUT_MS = 10000

export const CHECKS = Object.freeze([
  { id: 'entra', label: 'Microsoft Entra tenant' },
  { id: 'service', label: 'Artifact service reachable' },
  { id: 'grotta', label: 'Grótta model (Settings → Models)' },
  { id: 'signin', label: 'Signed in with your work account' },
  { id: 'api', label: 'Artifact service accepts your sign-in' },
  { id: 'blob', label: 'Blob storage (write, read, delete)' },
])

export class InputError extends Error {}

/** Which checks belong to which part of the configuration. Each part is checked and saved on its own. */
export const GROUPS = Object.freeze({ grotta: ['grotta'], artifacts: ['entra', 'service', 'signin', 'api', 'blob'] })

/**
 * Validate and normalise what a form sends: the artifact connection, the Grótta model provider
 * (endpoint, API key, model), or both. `scope: "all"` (the first-run gate) asks for every check.
 * A Grótta key left empty means "keep the stored key". Throws InputError listing every problem.
 */
export function readInput(body) {
  const problems = []
  if (!body || typeof body !== 'object') throw new InputError('Nothing to check.')
  let artifacts
  const a = body.artifacts
  if (a !== undefined) {
    if (!a || typeof a !== 'object') throw new InputError('The artifact connection details are malformed.')
    let url = typeof a.url === 'string' ? a.url.trim().replace(/\/+$/, '') : ''
    try {
      const u = new URL(url)
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error()
      url = u.origin + u.pathname.replace(/\/+$/, '')
    } catch { problems.push('Artifact service URL must be an https address') }
    const ids = {}
    for (const [key, label] of [['tenantId', 'Tenant ID'], ['clientId', 'Client ID'], ['apiClientId', 'API client ID']]) {
      const v = typeof a[key] === 'string' ? a[key].trim().toLowerCase() : ''
      if (!GUID.test(v)) problems.push(label + ' must be a GUID')
      ids[key] = v
    }
    artifacts = { url, ...ids, people: a.people === true }
  }
  let grotta
  const g = body.grotta
  if (g !== undefined) {
    if (!g || typeof g !== 'object') throw new InputError('The Grótta details are malformed.')
    let baseURL = typeof g.baseURL === 'string' ? g.baseURL.trim() : ''
    try {
      const u = new URL(baseURL)
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error()
      baseURL = u.origin + u.pathname.replace(/\/*$/, '/')
    } catch { problems.push('Grótta endpoint must be an https address') }
    const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : ''
    if (apiKey.length > 4096) problems.push('Grótta API key is too long')
    const model = typeof g.model === 'string' ? g.model.trim() : ''
    if (model.length > 200) problems.push('Grótta model name is too long')
    grotta = { baseURL, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) }
  }
  const all = body.scope === 'all'
  if (all && !artifacts) problems.push('The artifact connection details are required')
  if (all && !grotta) problems.push('The Grótta endpoint is required')
  if (!artifacts && !grotta) problems.push('Enter the artifact connection details or the Grótta model details')
  if (problems.length) throw new InputError(problems.join('. ') + '.')
  const groups = [...(grotta ? ['grotta'] : []), ...(artifacts ? ['artifacts'] : [])]
  return { artifacts, grotta, groups }
}

async function status(fetchImpl, url, init = {}) {
  try {
    const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...init })
    try { await res.arrayBuffer() } catch { /* body not needed */ }
    return { status: res.status }
  } catch (error) {
    return { status: 0, detail: error && error.name === 'TimeoutError' ? 'timed out' : 'could not connect' }
  }
}

const result = (id, state, extra = {}) => ({ id, label: CHECKS.find((c) => c.id === id).label, state, ...extra })
const fromStatus = (id, r) => r.status === 200
  ? result(id, 'ok', { status: 200 })
  : result(id, 'fail', { status: r.status, detail: r.detail || 'HTTP ' + r.status })

/**
 * The Grótta check alone. `grottaCheck` is the host's test of the Grótta model provider (the
 * harness's own model discovery, the Models page's "fetch models"): given typed details it tests
 * those once without storing anything; without them it tests the provider as configured. It
 * answers { status, detail?, models? }; the models the endpoint offers come back for picking.
 */
export async function checkGrotta({ grottaCheck, draft }) {
  let r
  try { r = await grottaCheck(draft) } catch (error) { r = { status: 0, detail: String(error && error.message || error).slice(0, 200) } }
  const out = fromStatus('grotta', r)
  if (Array.isArray(r.models)) out.models = r.models
  if (r.status === 200 && draft && draft.model && Array.isArray(r.models) && r.models.length > 0 && !r.models.includes(draft.model)) {
    return result('grotta', 'fail', { status: 200, detail: 'Grótta does not offer the model ' + draft.model, models: r.models })
  }
  return out
}

/**
 * Run the checks of the requested parts (default: all of them).
 * @param {{ input: { artifacts?: object, grotta?: object }, grottaCheck: (draft?: object) => Promise<{ status: number, detail?: string, models?: string[] }>, groups?: string[],
 *           getToken?: ((o?: {force?: boolean}) => Promise<string>) & { flowState?: () => any },
 *           isNotSignedIn?: (e: unknown) => boolean, fetchImpl?: typeof fetch }} o
 * @returns {Promise<{ checks: object[], allOk: boolean, signIn?: { userCode: string, verificationUri: string } }>}
 */
export async function runChecks({ input, grottaCheck, getToken, isNotSignedIn = () => false, fetchImpl = fetch, groups = ['grotta', 'artifacts'] }) {
  const wantGrotta = groups.includes('grotta')
  const wantArtifacts = groups.includes('artifacts') && input.artifacts
  const grotta = wantGrotta ? checkGrotta({ grottaCheck, draft: input.grotta }) : null
  const artifactChecks = wantArtifacts ? checkArtifacts({ artifacts: input.artifacts, getToken, isNotSignedIn, fetchImpl }) : null
  const [g, a] = await Promise.all([grotta, artifactChecks])
  const checks = [...(a ? a.checks.slice(0, 2) : []), ...(g ? [g] : []), ...(a ? a.checks.slice(2) : [])]
  return { checks, allOk: checks.length > 0 && checks.every((c) => c.state === 'ok'), ...(a && a.signIn ? { signIn: a.signIn } : {}) }
}

/** The artifact part: tenant, service, sign-in, service auth, blob storage. */
async function checkArtifacts({ artifacts, getToken, isNotSignedIn, fetchImpl }) {
  const { url, tenantId } = artifacts
  const [entra, service] = await Promise.all([
    status(fetchImpl, `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`),
    status(fetchImpl, url + '/healthz'),
  ])
  const checks = [fromStatus('entra', entra), fromStatus('service', service)]

  let token
  let signIn
  if (checks[0].state !== 'ok') {
    checks.push(result('signin', 'skipped', { detail: 'needs a valid tenant' }))
  } else {
    try {
      token = await getToken()
      checks.push(result('signin', 'ok'))
    } catch (error) {
      if (isNotSignedIn(error)) {
        const flow = getToken.flowState && getToken.flowState()
        if (flow && flow.userCode) signIn = { userCode: flow.userCode, verificationUri: flow.verificationUri }
        checks.push(result('signin', 'pending', { detail: flow && flow.error ? 'sign-in ' + flow.error + '; check again for a new code' : 'waiting for you to sign in' }))
      } else {
        checks.push(result('signin', 'fail', { detail: String(error && error.message || error).slice(0, 200) }))
      }
    }
  }

  if (!token || checks[1].state !== 'ok') {
    const why = !token ? 'needs sign-in' : 'needs the service'
    checks.push(result('api', 'skipped', { detail: why }), result('blob', 'skipped', { detail: why }))
  } else {
    const auth = { headers: { Authorization: 'Bearer ' + token } }
    const [api, blob] = await Promise.all([status(fetchImpl, url + '/v1/artifacts', auth), status(fetchImpl, url + '/v1/health', auth)])
    checks.push(fromStatus('api', api), fromStatus('blob', blob))
  }

  return { checks, signIn }
}

// ---------------------------------------------------------------- explanations
// Fixed text per failing check: what is wrong, what the user should do, what it means for the agent.
// Skipped checks are left out: they only follow from an earlier failure that is already explained.

const AUTH = new Set([401, 403])

/**
 * @param {object[]} checks - results from runChecks.
 * @param {{ url?: string, tenantId?: string }} artifacts - the saved connection, for names in the text.
 * @param {{ userCode: string, verificationUri: string } | undefined} signIn
 * @returns {{ id: string, label: string, problem: string, user: string, agent: string }[]}
 */
export function explain(checks, artifacts = {}, signIn) {
  const out = []
  const service = artifacts.url || 'the artifact service'
  const artifactsImpact = 'Publishing, sharing and listing artifacts will fail; local artifacts in the Artifact tab still work.'
  for (const c of checks) {
    if (c.state === 'ok' || c.state === 'skipped') continue
    const why = c.detail || (c.status ? 'HTTP ' + c.status : 'no answer')
    const add = (problem, user, agent) => out.push({ id: c.id, label: c.label, problem, user, agent })
    if (c.id === 'entra') add(`Microsoft Entra did not answer for this organisation's tenant (${why}).`,
      'Check your internet or VPN connection. If it keeps failing, ask your administrator to confirm the tenant ID.',
      'Sign-in to the artifact service is not possible. ' + artifactsImpact)
    else if (c.id === 'service') add(`The artifact service at ${service} is not answering (${why}).`,
      'Check your internet or VPN connection. If it keeps failing, your administrator needs to check the artifact service.',
      artifactsImpact)
    else if (c.id === 'grotta' && c.detail === 'no API key stored') add('No Grótta API key is stored.',
      'Enter your Grótta API key under Settings → Models → Grótta.',
      'Requests to the Grótta model will be refused.')
    else if (c.id === 'grotta' && AUTH.has(c.status)) add(`Grótta rejected the API key (${why}).`,
      'Enter a valid Grótta API key under Settings → Models → Grótta.',
      'Requests to the Grótta model may be refused.')
    else if (c.id === 'grotta' && c.status === 404) add(`The Grótta model provider is missing or has no endpoint (${why}).`,
      'Set Grótta up again under Settings → Grótta connection (or add it under Settings → Models).',
      'Requests to the Grótta model will fail.')
    else if (c.id === 'grotta') add(`Grótta is not answering (${why}).`,
      'Check your internet or VPN connection and the Grótta endpoint under Settings → Models. If it keeps failing, Grótta may be down; ask your administrator.',
      'Requests to the Grótta model may fail or be slow.')
    else if (c.id === 'signin' && c.state === 'pending') add('The work-account sign-in for artifacts has expired.',
      signIn ? `Open ${signIn.verificationUri} and enter the code ${signIn.userCode}.` : 'Choose "Check again" to get a sign-in code.',
      'The user must sign in again before artifacts can be published, shared or listed.')
    else if (c.id === 'signin') add(`Signing in to the artifact service failed (${why}).`,
      'Choose "Check again". If it keeps failing, ask your administrator to check the app registrations.',
      artifactsImpact)
    else if (c.id === 'api' && AUTH.has(c.status)) add(`The artifact service refused your sign-in (${why}).`,
      'Ask your administrator to assign you to the "Grótta Artifacts API" enterprise application (and the publisher role if you publish).',
      artifactsImpact)
    else if (c.id === 'api') add(`The artifact service could not list artifacts (${why}).`,
      'Your administrator needs to check the artifact service.', artifactsImpact)
    else if (c.id === 'blob') add(`The artifact service cannot use its blob storage (${why}).`,
      'Your administrator needs to check the service\'s access to its storage account.',
      'Publishing, updating and opening shared artifacts will fail.')
  }
  return out
}

/** The message the agent receives when the set of failing connections changes. */
export function agentNotice(explained, checkedAt) {
  if (explained.length === 0) {
    return {
      summary: 'Grótta connections restored',
      text: `[Origo connection status, checked ${checkedAt}] Every connection is working again. Artifact publishing and sharing are available.`,
    }
  }
  const lines = explained.map((e) => `- ${e.label}: ${e.problem} Impact: ${e.agent} What the user should do: ${e.user}`)
  const names = explained.map((e) => e.label).join(', ')
  return {
    summary: ('Connection problem: ' + names).slice(0, 120),
    text: [
      `[Origo connection status, checked ${checkedAt}] These connections are failing:`,
      ...lines,
      'Do not retry the affected operations until the user says it is fixed. Tell the user plainly what is not working and what they should do, in their language.',
    ].join('\n'),
  }
}
