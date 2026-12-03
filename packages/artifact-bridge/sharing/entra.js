/**
 * Entra ID sign-in for the artifact service: the OAuth device-code flow for a public client.
 * Pure Node, no DSH imports. Nothing here is tested against a real tenant yet, only against a fake
 * Entra endpoint, so the first real sign-in is the real check.
 *
 * How it works for the person: they press Share, and if they are not signed in they are told to open
 * a Microsoft page and type a short code. Microsoft's page does the real sign-in (SSO, MFA, Conditional
 * Access). This code never sees a password. Meanwhile it polls in the background; once the person
 * finishes, the tokens are kept and the next Share simply works. The refresh token lasts about 90 days
 * of use, so sign-in is rare.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { ServiceError } from './client.js'

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RENEW_MARGIN_MS = 120_000

/** Thrown when the person has to sign in; the message already says how. */
export class NotSignedInError extends ServiceError {
  constructor(message) { super(401, message); this.name = 'NotSignedInError' }
}

/** Refresh token on disk, mode 0600. Lives in the profile folder, out of the model's reach. */
export function createFileTokenStore(file) {
  return {
    async load() { try { return JSON.parse(await readFile(file, 'utf8')) } catch { return null } },
    async save(value) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = file + '.' + randomBytes(4).toString('hex') + '.tmp'
      await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
      await chmod(tmp, 0o600)
      await rename(tmp, file)
    },
    async clear() { try { await writeFile(file, '{}', { mode: 0o600 }) } catch { /* nothing to clear */ } },
  }
}

function decodeClaims(jwt) {
  try { return JSON.parse(Buffer.from(String(jwt).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) } catch { return {} }
}

/**
 * @param {{ tenantId: string, clientId: string, apiClientId: string, store: ReturnType<typeof createFileTokenStore>,
 *           graphScopes?: string[], authority?: string, fetchImpl?: typeof fetch, now?: () => number,
 *           sleep?: (ms: number) => Promise<void> }} o
 */
export function createEntraTokenProvider({
  tenantId, clientId, apiClientId, store, graphScopes = [],
  authority = 'https://login.microsoftonline.com', fetchImpl = fetch, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  for (const [k, v] of Object.entries({ tenantId, clientId, apiClientId })) {
    if (!GUID.test(v || '')) throw new ServiceError(0, k + ' must be a GUID')
  }
  const base = authority.replace(/\/+$/, '') + '/' + tenantId + '/oauth2/v2.0'
  const apiScope = 'api://' + apiClientId + '/artifacts.access'
  const cache = new Map() // resource key -> { token, expiresAt }
  let identity = null
  let flow = null // { userCode, verificationUri, expiresAt, done: boolean, error?: string }

  async function post(endpoint, params) {
    let res
    try {
      res = await fetchImpl(base + endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, ...params }), redirect: 'error',
      })
    } catch (error) {
      throw new ServiceError(0, 'Could not reach Microsoft sign-in: ' + (error instanceof Error ? error.message : String(error)))
    }
    const body = await res.json().catch(() => ({}))
    if (!res.ok) { const e = new ServiceError(res.status, body.error_description ? String(body.error_description).split('\r\n')[0] : (body.error || 'HTTP ' + res.status)); e.code = body.error; throw e }
    return body
  }

  async function remember(tok) {
    const stored = (await store.load()) || {}
    const claims = tok.id_token ? decodeClaims(tok.id_token) : {}
    if (tok.refresh_token) stored.refreshToken = tok.refresh_token
    if (claims.oid) stored.identity = { oid: String(claims.oid).toLowerCase(), name: claims.name || '', upn: claims.preferred_username || '' }
    stored.tenantId = tenantId
    stored.clientId = clientId
    await store.save(stored)
    if (stored.identity) identity = stored.identity
    return stored
  }

  async function startFlow() {
    const scope = [apiScope, 'offline_access', 'openid', 'profile'].join(' ')
    const body = await post('/devicecode', { scope })
    const f = {
      userCode: String(body.user_code), verificationUri: String(body.verification_uri),
      expiresAt: now() + (Number(body.expires_in) || 900) * 1000, done: false,
    }
    flow = f
    // Poll in the background; the person finishes on Microsoft's page.
    void (async () => {
      let interval = Math.max(Number(body.interval) || 5, 1) * 1000
      while (!f.done && now() < f.expiresAt) {
        await sleep(interval)
        try {
          const tok = await post('/token', { grant_type: DEVICE_GRANT, device_code: body.device_code })
          await remember(tok)
          cache.set('api', null)
          f.done = true
        } catch (error) {
          if (error.code === 'authorization_pending') continue
          if (error.code === 'slow_down') { interval += 5000; continue }
          f.done = true; f.error = error.code === 'authorization_declined' ? 'declined' : error.code === 'expired_token' ? 'expired' : (error.message || 'failed')
        }
      }
      if (!f.done) { f.done = true; f.error = 'expired' }
    })()
    return f
  }

  /** Exchange the stored refresh token for an access token for one resource. */
  async function refresh(scopes, key) {
    const stored = await store.load()
    if (!stored || !stored.refreshToken || stored.tenantId !== tenantId || stored.clientId !== clientId) return null
    try {
      const tok = await post('/token', { grant_type: 'refresh_token', refresh_token: stored.refreshToken, scope: scopes.join(' ') })
      if (tok.refresh_token || tok.id_token) await remember(tok)
      return { token: tok.access_token, expiresAt: now() + (Number(tok.expires_in) || 3600) * 1000 }
    } catch (error) {
      // Expired, revoked or no longer allowed (a Conditional Access change, a password reset): sign in again.
      if (error.code === 'invalid_grant' || error.code === 'interaction_required' || error.code === 'consent_required') {
        // A problem with the people-picker permission must never sign the person out of sharing itself.
        if (key === 'graph') throw new ServiceError(403, 'The people picker is not permitted for your account yet (Microsoft Graph consent is missing)')
        await store.clear(); return null
      }
      throw error
    }
  }

  async function tokenFor(key, scopes, { force }) {
    const hit = cache.get(key)
    if (!force && hit && hit.expiresAt - RENEW_MARGIN_MS > now()) return hit.token
    const fresh = await refresh(scopes, key)
    if (fresh) { cache.set(key, fresh); return fresh.token }
    // Not signed in. Reuse a running flow, or start one, and say what to do.
    if (!flow || (flow.done && flow.error)) await startFlow()
    if (flow.done && !flow.error) throw new ServiceError(0, 'Signed in, but no token could be obtained; try again')
    throw new NotSignedInError('Sign in to continue: open ' + flow.verificationUri + ' and enter the code ' + flow.userCode + ', then try again.')
  }

  const getToken = ({ force = false } = {}) => tokenFor('api', [apiScope], { force })
  getToken.identity = () => identity
  getToken.signOut = async () => { cache.clear(); identity = null; flow = null; await store.clear() }
  getToken.flowState = () => (flow ? { userCode: flow.userCode, verificationUri: flow.verificationUri, done: flow.done, error: flow.error } : null)
  getToken.graph = async ({ force = false } = {}) => {
    if (graphScopes.length === 0) throw new ServiceError(0, 'No Microsoft Graph permissions are configured for the people picker')
    return tokenFor('graph', graphScopes, { force })
  }
  getToken.loadIdentity = async () => { const s = await store.load(); identity = (s && s.identity) || identity; return identity }
  return getToken
}

/**
 * People picker from Microsoft Graph: users and groups of the tenant. Needs the delegated permissions
 * User.ReadBasic.All and Group.Read.All (admin consent) on the client registration. Cached for ten
 * minutes so a refresh does not list the whole directory again.
 */
export function createGraphDirectory({ getGraphToken, fetchImpl = fetch, now = () => Date.now(), ttlMs = 10 * 60 * 1000 }) {
  let cached = null
  async function page(url, token, out, limit) {
    for (let n = 0; url && n < limit; n++) {
      let res
      try { res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' }) } catch (error) {
        throw new ServiceError(0, 'Could not reach Microsoft Graph: ' + (error instanceof Error ? error.message : String(error)))
      }
      if (!res.ok) throw new ServiceError(res.status, 'Directory lookup failed (HTTP ' + res.status + ')')
      const body = await res.json()
      out.push(...(body.value || []))
      url = typeof body['@odata.nextLink'] === 'string' && body['@odata.nextLink'].startsWith('https://graph.microsoft.com/') ? body['@odata.nextLink'] : null
    }
  }
  return async function search(query = '') {
    if (!cached || now() - cached.at > ttlMs) {
      const token = await getGraphToken()
      const users = []; const groups = []
      await page('https://graph.microsoft.com/v1.0/users?$select=id,displayName,userPrincipalName&$top=500', token, users, 10)
      await page('https://graph.microsoft.com/v1.0/groups?$select=id,displayName&$top=500&$filter=securityEnabled eq true', token, groups, 10)
      cached = {
        at: now(),
        all: [
          ...users.filter((u) => GUID.test(u.id || '')).map((u) => ({ type: 'user', id: String(u.id).toLowerCase(), name: String(u.displayName || u.userPrincipalName || ''), upn: String(u.userPrincipalName || '') })),
          ...groups.filter((g) => GUID.test(g.id || '')).map((g) => ({ type: 'group', id: String(g.id).toLowerCase(), name: String(g.displayName || '') })),
        ],
      }
    }
    const q = String(query).trim().toLowerCase()
    return q ? cached.all.filter((p) => p.name.toLowerCase().includes(q) || (p.upn || '').toLowerCase().includes(q)) : cached.all
  }
}
