/**
 * HTTP client for the artifact service. Pure Node, no DSH imports.
 *
 * Runs in the host process, never in the browser: the service refuses browser cross-origin requests,
 * and tokens must never reach page code.
 */

export class ServiceError extends Error {
  /** @param {number} status HTTP status, or 0 for a network failure. */
  constructor(status, message) {
    super(message)
    this.name = 'ServiceError'
    this.status = status
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
// 2 MiB decoded plus base64 expansion, paths, and the response envelope.
const MAX_BUNDLE_RESPONSE_BYTES = 4 * 1024 * 1024

function artifactPayload({ content, files }) {
  if (typeof content === 'string' && files === undefined) return { content }
  if (content === undefined && Array.isArray(files)) return { files }
  throw new ServiceError(400, 'Provide either HTML content or folder files, not both')
}

async function readBundleJson(res) {
  if (!res.body) throw new ServiceError(502, 'The artifact service returned an invalid folder bundle')
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BUNDLE_RESPONSE_BYTES) {
        await reader.cancel()
        throw new ServiceError(502, 'The downloaded folder bundle is too large')
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch (error) {
    if (error instanceof ServiceError) throw error
    throw new ServiceError(502, 'The artifact service returned an invalid folder bundle')
  } finally {
    reader.releaseLock()
  }
}

/** A bearer token must never travel over plain http, except to this machine (the development server). */
export function assertSafeBaseUrl(raw) {
  let url
  try { url = new URL(raw) } catch { throw new ServiceError(0, 'The artifact service address is not a valid URL') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new ServiceError(0, 'The artifact service address must use https (plain http is only allowed for localhost)')
  }
  if (url.username || url.password) throw new ServiceError(0, 'The artifact service address must not contain credentials')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/**
 * @param {{ baseUrl: string, getToken: (opts?: { force?: boolean }) => Promise<string>, fetchImpl?: typeof fetch }} options
 */
export function createServiceClient({ baseUrl, getToken, fetchImpl = fetch }) {
  const base = assertSafeBaseUrl(baseUrl)

  async function request(method, path, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getToken({ force: attempt === 1 })
      let res
      try {
        res = await fetchImpl(base + path, {
          method,
          headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error', // never let a redirect carry the token somewhere else
        })
      } catch (error) {
        throw new ServiceError(0, 'Could not reach the artifact service: ' + (error instanceof Error ? error.message : String(error)))
      }
      if (res.status === 401 && attempt === 0) continue // expired token: fetch a fresh one once
      if (!res.ok) {
        let message = 'HTTP ' + res.status
        try { message = (await res.json()).error || message } catch { /* keep the status */ }
        throw new ServiceError(res.status, message)
      }
      return res
    }
    throw new ServiceError(401, 'Sign-in was refused')
  }

  const json = async (method, path, body) => (await request(method, path, body)).json()
  const enc = encodeURIComponent

  return {
    async list() { return (await json('GET', '/v1/artifacts')).artifacts },
    get(id) { return json('GET', '/v1/artifacts/' + enc(id)) },
    publish({ name, content, files, scope, acl }) {
      return json('POST', '/v1/artifacts', { name, ...artifactPayload({ content, files }), ...(scope ? { scope } : {}), ...(acl ? { acl } : {}) })
    },
    update(id, payload) {
      const body = artifactPayload(typeof payload === 'string' ? { content: payload } : (payload ?? {}))
      return json('PUT', '/v1/artifacts/' + enc(id) + '/content', body)
    },
    setAccess(id, { scope, acl }) {
      return json('PUT', '/v1/artifacts/' + enc(id) + '/acl', { ...(scope ? { scope } : {}), ...(acl ? { acl } : {}) })
    },
    async remove(id) { await request('DELETE', '/v1/artifacts/' + enc(id)) },
    /** @returns {Promise<{ content: Buffer, version: number, sha256: string, role: string }>} */
    async readContent(id, version) {
      const res = await request('GET', '/v1/artifacts/' + enc(id) + '/content' + (version ? '?v=' + Number(version) : ''))
      return {
        content: Buffer.from(await res.arrayBuffer()),
        version: Number(res.headers.get('x-artifact-version')),
        sha256: res.headers.get('x-artifact-sha256') || '',
        role: res.headers.get('x-artifact-role') || '',
      }
    },
    async readBundle(id, version) {
      const res = await request('GET', '/v1/artifacts/' + enc(id) + '/bundle' + (version ? '?v=' + Number(version) : ''))
      return readBundleJson(res)
    },
  }
}
