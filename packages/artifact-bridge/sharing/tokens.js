/**
 * Token providers: where the bearer token for the artifact service comes from.
 *
 * dev:   asks the local development server to mint a token for a made-up person.
 * entra: (not built yet) device-code sign-in against the company tenant, once devops provides the
 *        app registrations. It plugs in here without changing anything else.
 */
import { assertSafeBaseUrl, ServiceError } from './client.js'

/** Seconds of remaining lifetime below which a cached token is renewed. */
const RENEW_MARGIN = 120

export function createDevTokenProvider({ baseUrl, user, fetchImpl = fetch, now = () => Date.now() }) {
  const base = assertSafeBaseUrl(baseUrl)
  if (new URL(base).hostname !== '127.0.0.1' && new URL(base).hostname !== 'localhost') {
    throw new ServiceError(0, 'The development sign-in only works against a server on this machine')
  }
  let cached = null
  let identity = null
  async function getToken({ force = false } = {}) {
    if (!force && cached && cached.expiresAt - RENEW_MARGIN * 1000 > now()) return cached.token
    let res
    try {
      res = await fetchImpl(base + '/dev/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user }), redirect: 'error',
      })
    } catch (error) {
      throw new ServiceError(0, 'Could not reach the development server: ' + (error instanceof Error ? error.message : String(error)))
    }
    if (!res.ok) throw new ServiceError(res.status, 'Development sign-in failed for "' + user + '"')
    const body = await res.json()
    cached = { token: body.access_token, expiresAt: now() + body.expires_in * 1000 }
    identity = body.user
    return cached.token
  }
  getToken.identity = () => identity
  return getToken
}

/** Directory search (people picker) against the development server. */
export function createDevDirectory({ baseUrl, fetchImpl = fetch }) {
  const base = assertSafeBaseUrl(baseUrl)
  return async function search(query = '') {
    const res = await fetchImpl(base + '/dev/directory?q=' + encodeURIComponent(query), { redirect: 'error' })
    if (!res.ok) throw new ServiceError(res.status, 'Directory lookup failed')
    return (await res.json()).results
  }
}
