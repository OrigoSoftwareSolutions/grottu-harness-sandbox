/**
 * HTTP endpoints for the connection gate and the "Grótta connection" settings section, mounted on
 * the harness's own local web server under /origo-setup. Every request must carry the per-launch
 * secret the host injects into the page (x-origo-setup-token); a custom header also means a foreign
 * web page cannot send one without a CORS preflight, which this never answers. Secrets are only
 * ever written, never returned.
 *
 *   GET  /state       { artifacts?, hasKey }                     current settings, for the forms
 *   GET  /status      { validatedOnce, health, problems }        latest monitor result (no new check)
 *   POST /recheck     same as status, after running every check now
 *   POST /check       { artifacts?, grotta?: { baseURL, apiKey?, model? }, scope? } -> { checks, allOk, signIn? }
 *   POST /save        same body; saves the given parts only when their checks all return 200. Saving
 *                     Grótta creates (or updates) the "Grótta" model provider on the Models page and
 *                     makes it the default model.
 *   GET  /account     { configured, signedIn, identity }
 *   POST /signin      start or continue the work-account sign-in -> { signedIn, identity?, signIn? }
 *   POST /signout     forget the work-account sign-in -> status
 *   POST /forget-key  remove the stored Grótta key -> status
 *   POST /make-default make the Grótta model the default model -> state
 *   POST /reset       back to first run on this machine -> status (the gate blocks again)
 *
 * Each part is checked on its own: a body with only `grotta` runs the Grótta check, one with only
 * `artifacts` runs the five artifact checks, `scope: "all"` (first-run gate) runs every check.
 */
import { timingSafeEqual } from 'node:crypto'
import { InputError, readInput, runChecks } from './checks.js'

const MAX_BODY = 16 * 1024

/**
 * @param {{
 *   token: string, origin: () => string | undefined,
 *   grottaCheck: (apiKey?: string) => Promise<{ status: number, detail?: string }>,
 *   tokenSourceFor: (artifacts: object) => any, isNotSignedIn: (e: unknown) => boolean,
 *   readState: () => Promise<{ artifacts?: object, hasKey: boolean }>,
 *   save: (input: { artifacts?: object, grotta?: object, models?: string[] }) => Promise<void>,
 *   makeDefault: () => Promise<object>,
 *   monitor: { snapshot: () => object, refresh: () => Promise<object> },
 *   account: { status: () => Promise<object>, signIn: () => Promise<object>, signOut: () => Promise<object> },
 *   forgetKey: () => Promise<object>, reset: () => Promise<object>,
 *   fetchImpl?: typeof fetch,
 * }} deps
 */
export function createSetupHandler(deps) {
  const expected = Buffer.from(deps.token)

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(body))
  }

  async function readBody(req) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (type !== 'application/json') throw new InputError('Expected JSON.')
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY) throw new InputError('Request too large.')
      chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new InputError('Invalid JSON.') }
  }

  async function check(body) {
    const input = readInput(body)
    // Typed Grótta details are tested once, unsaved; nothing typed tests the provider as configured.
    const outcome = await runChecks({
      input, grottaCheck: deps.grottaCheck, groups: input.groups,
      getToken: input.artifacts ? deps.tokenSourceFor(input.artifacts) : undefined,
      isNotSignedIn: deps.isNotSignedIn, fetchImpl: deps.fetchImpl,
    })
    return { input, outcome }
  }

  const POST = {
    '/recheck': () => deps.monitor.refresh(),
    '/signin': () => deps.account.signIn(),
    '/signout': () => deps.account.signOut(),
    '/forget-key': () => deps.forgetKey(),
    '/make-default': () => deps.makeDefault(),
    '/reset': () => deps.reset(),
  }

  return async function handle(req, res) {
    try {
      const given = Buffer.from(String(req.headers['x-origo-setup-token'] || ''))
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 403, { error: 'forbidden' })
      const origin = req.headers.origin
      if (origin !== undefined && origin !== deps.origin()) return send(res, 403, { error: 'forbidden' })

      const route = new URL(req.url || '/', 'http://local').pathname.replace(/^\/origo-setup/, '')
      if (req.method === 'GET') {
        if (route === '/state') return send(res, 200, await deps.readState())
        if (route === '/status') return send(res, 200, deps.monitor.snapshot())
        if (route === '/account') return send(res, 200, await deps.account.status())
      }
      if (req.method === 'POST') {
        if (POST[route]) return send(res, 200, await POST[route]())
        if (route === '/check') {
          const { outcome } = await check(await readBody(req))
          return send(res, 200, outcome)
        }
        if (route === '/save') {
          const { input, outcome } = await check(await readBody(req))
          if (!outcome.allOk) return send(res, 409, { saved: false, ...outcome })
          await deps.save({ artifacts: input.artifacts, grotta: input.grotta, models: outcome.checks.find((c) => c.id === 'grotta')?.models })
          const status = await deps.monitor.refresh()
          return send(res, 200, { saved: true, ...outcome, status })
        }
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof InputError) return send(res, 400, { error: error.message })
      return send(res, 500, { error: 'setup failed: ' + String(error && error.message || error).slice(0, 200) })
    }
  }
}
