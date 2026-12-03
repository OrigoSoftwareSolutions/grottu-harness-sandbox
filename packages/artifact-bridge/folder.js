import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { ArtifactRequestError, MAX_ARTIFACT_BYTES } from './present.js'

export const MAX_FOLDER_FILES = 128
const segment = /^(?!(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$))[A-Za-z0-9_-][A-Za-z0-9_.-]*(?<!\.)$/i
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const fail = (msg) => { throw new ArtifactRequestError(msg) }
const relative = (root, dir) => {
  const rel = path.relative(root, dir)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) fail('Choose a folder inside the working directory')
  return rel
}

export function normalizeFolderFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FOLDER_FILES) fail('Artifact folders must contain 1–128 files')
  const names = new Map()
  let bytes = 0
  let entry = false
  const normalized = files.map((file) => {
    const { path: key, data } = file ?? {}
    if (typeof key !== 'string' || key.length > 200) fail('Invalid artifact asset path')
    const parts = key.split('/')
    if (!parts.every((part) => segment.test(part))) fail('Invalid artifact asset path: ' + key)
    for (let i = 1; i <= parts.length; i++) {
      const node = parts.slice(0, i).join('/')
      const lower = node.toLowerCase()
      const isFile = i === parts.length
      const previous = names.get(lower)
      if (previous && (isFile || previous.isFile || previous.node !== node)) fail('Conflicting artifact paths: ' + key)
      if (!previous) names.set(lower, { node, isFile })
    }
    if (typeof data !== 'string' || data.length > Math.ceil(MAX_ARTIFACT_BYTES / 3) * 4 || !base64.test(data)) fail('Invalid asset data: ' + key)
    const decoded = Buffer.from(data, 'base64')
    if (decoded.toString('base64') !== data) fail('Noncanonical asset data: ' + key)
    bytes += decoded.length
    if (bytes > MAX_ARTIFACT_BYTES) fail('Artifact folder exceeds 2 MiB')
    if (key === 'index.html' && decoded.length) entry = true
    return { path: key, data }
  })
  if (!entry) fail('Artifact folder needs a non-empty index.html')
  return normalized.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export async function collectFolder({ cwd, input }) {
  if (typeof input !== 'string' || !input.trim()) fail('path must not be empty')
  const root = await realpath(cwd)
  const dir = path.resolve(root, path.isAbsolute(input) ? path.relative(cwd, input) : input)
  const rel = relative(root, dir)
  if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) fail('Artifact folder must be a directory without symlinks')
  const files = []
  let bytes = 0
  let entries = 0
  async function walk(sub, prefix = '') {
    if (await realpath(sub) !== sub) fail('Symlinks are not allowed in artifact folders')
    for (const item of await readdir(sub, { withFileTypes: true })) {
      if (++entries > 512) fail('Artifact folder contains too many entries')
      // Dotfiles are never collected (e.g. .git and .env).
      if (item.name.startsWith('.')) continue
      if (!segment.test(item.name)) fail('Invalid artifact asset name: ' + item.name)
      const key = prefix + item.name
      if (key.length > 200) fail('Artifact asset path exceeds 200 characters')
      const full = path.join(sub, item.name)
      if (item.isDirectory()) { await walk(full, key + '/'); continue }
      if (!item.isFile() || files.length >= MAX_FOLDER_FILES) fail('Only regular files are allowed (limit 128 files; no symlinks)')
      if (await realpath(full) !== full) fail('Symlinks are not allowed in artifact folders')
      const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const opened = await fd.stat()
        const current = await lstat(full)
        if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== current.ino || opened.dev !== current.dev || await realpath(full) !== full) fail('Artifact file changed or is a link: ' + key)
        if (opened.size > MAX_ARTIFACT_BYTES - bytes) fail('Artifact folder exceeds 2 MiB')
        const buf = Buffer.alloc(opened.size + 1)
        let length = 0
        while (length < buf.length) {
          const { bytesRead } = await fd.read(buf, length, buf.length - length, null)
          if (!bytesRead) break
          length += bytesRead
        }
        if (length !== opened.size) fail('Artifact file changed size: ' + key)
        bytes += length
        files.push({ path: key, data: buf.subarray(0, length).toString('base64') })
      } finally { await fd.close() }
    }
  }
  await walk(dir)
  return { path: rel.split(path.sep).join('/'), title: path.basename(dir).slice(0, 80), bytes, files: normalizeFolderFiles(files) }
}

// The browser reads this snapshot through the existing session-scoped Workspace Remote.
// It is artifact content, not an authority or permission record.
export async function writeFolderPreview({ cwd, input, files, canonicalPath = input }) {
  const root = await realpath(cwd)
  const parts = ['.grotta', 'previews']
  let dir = root
  for (const name of parts) {
    dir = path.join(dir, name)
    await mkdir(dir, { mode: 0o700 }).catch((err) => { if (err.code !== 'EEXIST') throw err })
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) fail('Preview directory must not be a symlink')
  }
  const key = createHash('sha256').update(input.trim()).digest('hex') + '.json'
  const temp = path.join(dir, randomBytes(16).toString('hex') + '.tmp')
  const body = JSON.stringify({ path: canonicalPath, files: normalizeFolderFiles(files) })
  const fd = await open(temp, 'wx', 0o600)
  try {
    try { await fd.writeFile(body) } finally { await fd.close() }
    if (await realpath(dir) !== dir) fail('Preview directory changed')
    await rename(temp, path.join(dir, key))
  } catch (err) {
    if (await realpath(dir).catch(() => null) === dir) await unlink(temp).catch(() => {})
    throw err
  }
  return [...parts, key].join('/')
}
