import { realpath } from 'node:fs/promises'
import { readCacheJson, writeCacheJson } from './sharing/engine.js'

export const LOCAL_CATALOG_FILE = 'local-artifacts.json'
export const MAX_LOCAL_ARTIFACTS = 100
const MAX_CATALOG_BYTES = 512 * 1024
const pending = new Map()
const ARTIFACT_ID = /^a[A-Za-z0-9_-]{16}$/
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/
const validSessionId = (id) => typeof id === 'string' && id === id.trim() && SESSION_ID.test(id)
const validArtifactId = (id) => typeof id === 'string' && id.length === 17 && ARTIFACT_ID.test(id)

// The library is an index, not permission to open the recorded path. local-open checks
// the actual filesystem again. Shared downloads are never promoted into this index.
export function isCatalogPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 1024 && path.trim() === path &&
    !/[\\:\u0000-\u001f\u007f]/.test(path) && !/^\.grotta(?:\/|$)/i.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
}

function cleanTitle(title, path) {
  const clean = (typeof title === 'string' ? title : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80)
  return clean || path.split('/').at(-1).slice(0, 80)
}

function cleanRecords(raw) {
  if (raw?.version !== 1 || !Array.isArray(raw.artifacts)) return []
  const seen = new Set()
  const records = []
  for (const item of raw.artifacts) {
    if (!isCatalogPath(item?.path) || seen.has(item.path)) continue
    if (item.kind !== undefined && item.kind !== 'folder') continue
    if (typeof item.updatedAt !== 'string' || item.updatedAt.length !== 24) continue
    const instant = Date.parse(item.updatedAt)
    if (!Number.isFinite(instant) || new Date(instant).toISOString() !== item.updatedAt) continue
    seen.add(item.path)
    records.push({ path: item.path, title: cleanTitle(item.title, item.path), ...(item.kind === 'folder' ? { kind: 'folder' } : {}),
      ...(validSessionId(item.sessionId) ? { sessionId: item.sessionId } : {}), updatedAt: item.updatedAt })
    if (records.length >= MAX_LOCAL_ARTIFACTS) break
  }
  return records
}

function cleanSharedThreads(raw) {
  if (raw?.version !== 1 || !raw.sharedThreads || typeof raw.sharedThreads !== 'object' || Array.isArray(raw.sharedThreads)) return new Map()
  return new Map(Object.entries(raw.sharedThreads).filter(([id, thread]) => validArtifactId(id) && validSessionId(thread)).slice(0, MAX_LOCAL_ARTIFACTS))
}

async function editCatalog(cwd, update) {
  const root = await realpath(cwd)
  const previous = pending.get(root) || Promise.resolve()
  const operation = previous.catch(() => {}).then(async () => {
    const raw = await readCacheJson(root, LOCAL_CATALOG_FILE, MAX_CATALOG_BYTES)
    const shared = cleanSharedThreads(raw)
    const artifacts = update(cleanRecords(raw), shared)
    const catalog = { version: 1, artifacts, ...(shared.size ? { sharedThreads: Object.fromEntries(shared) } : {}) }
    while (Buffer.byteLength(JSON.stringify(catalog, null, 2)) > MAX_CATALOG_BYTES) artifacts.pop()
    await writeCacheJson(root, LOCAL_CATALOG_FILE, catalog)
  })
  pending.set(root, operation)
  try { await operation } finally { if (pending.get(root) === operation) pending.delete(root) }
}

/** Add or refresh one canonical artifact after the workspace and content have been validated. */
export async function rememberLocalArtifact(cwd, artifact, { preserveTitle = false, sessionId } = {}) {
  if (!isCatalogPath(artifact?.path)) return
  await editCatalog(cwd, (old) => {
    const found = old.find((item) => item.path === artifact.path)
    const origin = found?.sessionId ?? sessionId
    const entry = {
      path: artifact.path,
      title: cleanTitle(preserveTitle ? found?.title ?? artifact.title : artifact.title, artifact.path),
      ...(artifact.kind === 'folder' ? { kind: 'folder' } : {}),
      ...(validSessionId(origin) ? { sessionId: origin } : {}),
      updatedAt: new Date().toISOString(),
    }
    return [entry, ...old.filter((item) => item.path !== entry.path)].slice(0, MAX_LOCAL_ARTIFACTS)
  })
}

/** Associate a verified share with this viewer's local chat only. Never send this record to the service. */
export async function rememberSharedThread(cwd, id, { sessionId, sourcePath } = {}) {
  if (!validArtifactId(id) || !validSessionId(sessionId)) return
  await editCatalog(cwd, (artifacts, shared) => {
    const origin = shared.get(id) ?? artifacts.find((item) => item.path === sourcePath)?.sessionId ?? sessionId
    shared.delete(id)
    const remaining = [...shared].slice(0, MAX_LOCAL_ARTIFACTS - 1)
    shared.clear()
    shared.set(id, origin)
    for (const row of remaining) shared.set(...row)
    return artifacts
  })
}
