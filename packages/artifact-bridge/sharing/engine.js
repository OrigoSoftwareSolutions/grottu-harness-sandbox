/**
 * Sharing actions: publish a workspace artifact to the service, change who can see it, fetch what
 * others shared. Pure Node, no DSH imports.
 *
 * Local files, all under <workspace>/.grotta/:
 *   state.json            what the Artifact tab shows: your artifacts, shared-with-you, the directory
 *   shared/<id>/v<n>.html single-file copies fetched from the service
 *   shared/<id>/v<n>/     versioned folder copies fetched from the service
 *
 * The map of which workspace file is which service artifact (path -> id) is NOT kept in the workspace:
 * the model can write there, and a doctored map could make a click on Share overwrite a different
 * artifact. It lives in the profile folder, passed in as `linksFile`.
 *
 * None of the workspace files is an authority. The service decides who may see what on every request; these
 * files only remember and display. Nothing is uploaded unless a person asked for it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MAX_ARTIFACT_BYTES, resolveArtifact } from '../present.js'
import { collectFolder, normalizeFolderFiles, writeFolderPreview } from '../folder.js'
import { ServiceError } from './client.js'

const ID_RE = /^a[A-Za-z0-9_-]{16}$/
export const STATE_DIR = '.grotta'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const folderDigest = (files) => sha256(JSON.stringify(files))
const unsafeCache = () => new ServiceError(409, 'The local artifact cache is unsafe or has changed; the download was not saved')
const invalidDownload = () => new ServiceError(502, 'The artifact service returned an invalid download; it was not saved')
const checksumMismatch = () => new ServiceError(502, 'The downloaded artifact does not match its checksum; it was not saved')
const kindOf = (info) => info.kind === 'folder' ? { kind: 'folder' } : {}

async function existsAt(file) {
  try { return await lstat(file) } catch (error) { if (error.code !== 'ENOENT') throw error; return null }
}

async function assertDirectory(dir) {
  const stat = await existsAt(dir)
  if (!stat?.isDirectory() || await realpath(dir) !== dir) throw unsafeCache()
}

async function ensureChildDirectory(parent, name) {
  const dir = path.join(parent, name)
  await assertDirectory(parent)
  try { await mkdir(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  await assertDirectory(dir)
  return dir
}

async function cacheDirectory(cwd, ...segments) {
  let dir = await ensureChildDirectory(await realpath(cwd), STATE_DIR)
  for (const segment of segments) dir = await ensureChildDirectory(dir, segment)
  return dir
}

async function writeCacheFile(dir, name, content) {
  const dest = path.join(dir, name)
  const tmp = path.join(dir, '.write-' + randomBytes(12).toString('hex'))
  await assertDirectory(dir)
  const previous = await existsAt(dest)
  if (previous && !previous.isFile()) throw unsafeCache()
  await writeFile(tmp, content, { flag: 'wx', mode: 0o600 })
  await assertDirectory(dir)
  // Atomic replacement never opens an existing file (or symlink) for writing.
  await rename(tmp, dest)
}

// Also used by the human command, so an error reporting a refused download cannot
// subsequently write last-result.json through a workspace-controlled cache symlink.
const CACHE_JSON_NAMES = new Set(['state.json', 'last-result.json', 'local-artifacts.json'])

export async function writeCacheJson(cwd, name, value) {
  if (!CACHE_JSON_NAMES.has(name)) throw unsafeCache()
  await writeCacheFile(await cacheDirectory(cwd), name, JSON.stringify(value, null, 2))
}

// Catalog data is workspace-writable, so never follow a link or allocate based on an unbounded file.
export async function readCacheJson(cwd, name, maxBytes) {
  if (!CACHE_JSON_NAMES.has(name) || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) throw unsafeCache()
  const file = path.join(await cacheDirectory(cwd), name)
  const previous = await existsAt(file)
  if (!previous) return null
  if (!previous.isFile()) throw unsafeCache()
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await fd.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== previous.ino || opened.dev !== previous.dev || await realpath(file) !== file) throw unsafeCache()
    if (opened.size > maxBytes) return null
    const buf = Buffer.alloc(opened.size + 1)
    let used = 0
    while (used < buf.length) {
      const { bytesRead } = await fd.read(buf, used, buf.length - used, null)
      if (bytesRead === 0) break
      used += bytesRead
    }
    if (used !== opened.size) return null
    try { return JSON.parse(buf.toString('utf8', 0, used)) } catch { return null }
  } finally { await fd.close() }
}

async function saveFolder(parent, name, files, digest) {
  const dest = path.join(parent, name)
  const validateExisting = async () => {
    await assertDirectory(dest)
    let existing
    try { existing = await collectFolder({ cwd: parent, input: name }) } catch { throw unsafeCache() }
    if (folderDigest(existing.files) !== digest) throw unsafeCache()
  }
  if (await existsAt(dest)) {
    await validateExisting()
    return
  }

  await assertDirectory(parent)
  const stage = await mkdtemp(path.join(parent, '.download-'))
  const directories = new Map([['', stage]])
  let moved = false
  try {
    for (const file of files) {
      const segments = file.path.split('/')
      const filename = segments.pop()
      let key = ''
      let dir = stage
      for (const segment of segments) {
        key += '/' + segment
        if (!directories.has(key)) directories.set(key, await ensureChildDirectory(dir, segment))
        dir = directories.get(key)
      }
      await assertDirectory(dir)
      await writeFile(path.join(dir, filename), Buffer.from(file.data, 'base64'), { flag: 'wx', mode: 0o600 })
    }
    await assertDirectory(parent)
    await assertDirectory(stage)
    if (await existsAt(dest)) {
      await validateExisting()
    } else {
      try { await rename(stage, dest); moved = true } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error
        await validateExisting()
      }
    }
  } finally {
    // Only clean up the staging path if we can still verify its exact location.
    if (!moved && await realpath(stage).catch(() => null) === stage) await rm(stage, { recursive: true, force: true })
  }
}

function isCachedCopy(rel) {
  const key = rel.toLowerCase()
  return key === STATE_DIR + '/shared' || key.startsWith(STATE_DIR + '/shared/')
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + randomBytes(4).toString('hex') + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2))
  await rename(tmp, file)
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return fallback }
}

/**
 * @param {{ cwd: string, client: ReturnType<import('./client.js').createServiceClient>,
 *           directory?: (q?: string) => Promise<Array<{type:string,id:string,name:string,upn?:string}>>,
 *           identity?: () => ({oid:string,name:string,upn:string}|null) }} deps
 */
export function createSharing({ cwd, client, directory, identity, linksFile }) {
  if (typeof linksFile !== 'string' || !path.isAbsolute(linksFile)) throw new Error('createSharing needs an absolute linksFile outside the workspace')
  if (path.resolve(linksFile).startsWith(path.resolve(cwd) + path.sep)) throw new Error('linksFile must not be inside the workspace')
  const readLinks = async () => (await readJson(linksFile, { version: 1, links: {} })).links ?? {}
  const writeLinks = (links) => writeJsonAtomic(linksFile, { version: 1, links })

  /** Rebuild state.json from the service. Called after every action so the tab never shows stale sharing. */
  async function sync() {
    const [list, links, people] = await Promise.all([
      client.list(),
      readLinks(),
      directory ? directory('').catch(() => []) : Promise.resolve([]),
    ])
    const byId = new Map(Object.entries(links).map(([p, l]) => [l.id, p]))
    const decorate = (a) => ({ ...a, ...(byId.has(a.id) ? { path: byId.get(a.id) } : {}) })
    const state = {
      version: 1,
      fetchedAt: new Date().toISOString(),
      user: identity?.() ?? null,
      mine: list.filter((a) => a.role === 'owner').map(decorate),
      shared: list.filter((a) => a.role !== 'owner').map(decorate),
      directory: people,
    }
    await writeCacheJson(cwd, 'state.json', state)
    return state
  }

  async function share({ path: input, name, scope, acl }) {
    const denyCopy = () => new ServiceError(400, 'This is a copy of something shared with you; only its owner can share it')
    if (typeof input === 'string' && isCachedCopy(path.relative(cwd, path.resolve(cwd, input)).split(path.sep).join('/'))) throw denyCopy()
    const info = await resolveArtifact({ cwd, input })
    if (isCachedCopy(info.path)) throw denyCopy()
    const folder = info.kind === 'folder'
    const payload = folder ? { files: info.files } : { content: await readFile(path.join(cwd, info.path), 'utf8') }
    const digest = folder ? folderDigest(payload.files) : sha256(Buffer.from(payload.content, 'utf8'))
    const links = await readLinks()
    const link = links[info.path]
    let meta = null
    let created = false
    if (link) {
      try {
        meta = await client.get(link.id)
        if ((link.kind === 'folder') !== folder || link.sha256 !== digest) meta = await client.update(link.id, folder ? payload : payload.content)
        if (scope !== undefined || acl !== undefined) meta = await client.setAccess(link.id, { scope, acl })
      } catch (error) {
        // Deleted on the service, or access lost: forget the stale link and publish afresh.
        if (!(error instanceof ServiceError) || error.status !== 404) throw error
        meta = null
      }
    }
    if (meta === null) {
      meta = await client.publish({ name: name || info.title, ...payload, scope, acl })
      created = true
    }
    links[info.path] = { ...kindOf(info), id: meta.id, name: meta.name, sha256: digest, version: meta.latest_version, sharedAt: new Date().toISOString() }
    await writeLinks(links)
    await sync()
    return { ...kindOf(info), path: info.path, id: meta.id, name: meta.name, version: meta.latest_version, scope: meta.scope, shares: (meta.acl ?? []).length, created }
  }

  async function setAccess({ path: input, id, scope, acl }) {
    if (id !== undefined) {
      if (input !== undefined || typeof id !== 'string' || !ID_RE.test(id)) throw new ServiceError(400, 'That is not an unambiguous artifact id')
      // Cached copies have no local link. The service authorizes the ACL mutation directly.
      const meta = await client.setAccess(id, { scope, acl })
      await sync()
      return { id: meta.id, name: meta.name, scope: meta.scope, shares: (meta.acl ?? acl ?? []).length }
    }
    const info = await resolveArtifact({ cwd, input })
    const link = (await readLinks())[info.path]
    if (!link) throw new ServiceError(404, 'This artifact has not been shared yet')
    const meta = await client.setAccess(link.id, { scope, acl })
    await sync()
    return { ...kindOf(info), path: info.path, id: meta.id, name: meta.name, scope: meta.scope, shares: (meta.acl ?? []).length }
  }

  async function stopSharing({ path: input }) {
    const info = await resolveArtifact({ cwd, input })
    const links = await readLinks()
    const link = links[info.path]
    if (!link) throw new ServiceError(404, 'This artifact has not been shared')
    await client.remove(link.id)
    delete links[info.path]
    await writeLinks(links)
    await sync()
    return { ...kindOf(info), path: info.path, id: link.id, name: link.name }
  }

  // Try the legacy content route first so old service deployments still work.
  async function download(id) {
    try { return { kind: 'legacy', body: await client.readContent(id) } } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 415) throw error
    }
    return { kind: 'folder', body: await client.readBundle(id) }
  }

  /** Fetch an artifact someone shared with you and cache it for local rendering. */
  async function open({ id }) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new ServiceError(400, 'That is not an artifact id')
    const [meta, { kind, body }] = await Promise.all([client.get(id), download(id)])
    if (!body || !Number.isSafeInteger(body.version) || body.version < 1) throw invalidDownload()
    const folder = kind === 'folder'
    let files
    if (folder) {
      try { files = normalizeFolderFiles(body.files) } catch { throw invalidDownload() }
      if (typeof body.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.sha256) || body.sha256 !== folderDigest(files)) throw checksumMismatch()
    } else {
      if (!Buffer.isBuffer(body.content) || body.content.length > MAX_ARTIFACT_BYTES) throw invalidDownload()
      if (body.sha256 && body.sha256 !== sha256(body.content)) throw checksumMismatch()
    }
    const name = 'v' + body.version + (folder ? '' : '.html')
    const rel = [STATE_DIR, 'shared', id, name].join('/')
    const parent = await cacheDirectory(cwd, 'shared', id)
    if (folder) {
      await saveFolder(parent, name, files, body.sha256)
      await writeFolderPreview({ cwd, input: rel, files })
    } else {
      await writeCacheFile(parent, name, body.content)
    }
    await sync()
    return { ...kindOf({ kind }), path: rel, id, name: meta.name, version: body.version, role: body.role, owner: meta.owner }
  }

  return { sync, share, setAccess, stopSharing, open, readLinks }
}
