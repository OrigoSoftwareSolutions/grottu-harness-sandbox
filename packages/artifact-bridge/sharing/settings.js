/**
 * Where the sharing service lives and who you are. A small JSON file in the profile folder, read on
 * every command so a change takes effect without a restart. Holds no secrets.
 *
 *   { "mode": "dev", "url": "http://127.0.0.1:8787", "user": "alice" }
 *
 * mode "dev"   the local development server (made-up people, files on disk)
 * mode "entra" the company service with Entra sign-in:
 *   { "mode": "entra", "url": "https://artifacts.corp.example", "tenantId": "<guid>", "clientId": "<guid>",
 *     "apiClientId": "<guid>", "people": true }
 *   clientId is the sign-in app registration (public client), apiClientId the service's registration.
 *   "people": true turns on the people picker from Microsoft Graph (needs admin-consented read permissions).
 */
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export class SettingsError extends Error {}

export function settingsPath(env = process.env, home = os.homedir()) {
  const profile = env.DSH_PROFILE_DIR || path.join(home, '.dsh', 'profiles', 'desktop')
  return path.join(profile, 'artifact-sharing.json')
}

export async function loadSettings(file = settingsPath()) {
  let raw
  try { raw = await readFile(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new SettingsError('Sharing is not set up yet. Create ' + file + ' with {"mode":"dev","url":"http://127.0.0.1:8787","user":"alice"}.')
    }
    throw new SettingsError('Could not read ' + file)
  }
  let value
  try { value = JSON.parse(raw) } catch { throw new SettingsError(file + ' is not valid JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new SettingsError(file + ' must contain a JSON object')
  if (value.mode === 'entra') {
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    for (const key of ['tenantId', 'clientId', 'apiClientId']) {
      if (typeof value[key] !== 'string' || !guid.test(value[key])) throw new SettingsError('"' + key + '" in ' + file + ' must be a GUID from the Entra app registration')
    }
    if (typeof value.url !== 'string' || !value.url.startsWith('https://')) throw new SettingsError('"url" in ' + file + ' must be an https address')
    return { mode: 'entra', url: value.url, tenantId: value.tenantId.toLowerCase(), clientId: value.clientId.toLowerCase(), apiClientId: value.apiClientId.toLowerCase(), people: value.people === true }
  }
  if (value.mode !== 'dev') throw new SettingsError('"mode" in ' + file + ' must be "dev" or "entra"')
  if (typeof value.url !== 'string' || typeof value.user !== 'string' || value.user.trim() === '') {
    throw new SettingsError(file + ' needs "url" and "user" as text')
  }
  return { mode: 'dev', url: value.url, user: value.user.trim() }
}
