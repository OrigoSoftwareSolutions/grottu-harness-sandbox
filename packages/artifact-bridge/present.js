/**
 * Pure file checks for the present_artifact tool. No DSH imports, so it can be tested in plain Node.
 *
 * The tool only validates and describes the file; the browser reads the bytes later through the
 * session's own file Remote, which enforces the session's file sandbox. These checks keep the model
 * from presenting things that could never render and keep the tool from probing outside the workspace.
 */
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024

/** A message the model can act on; thrown for any problem with the request. */
export class ArtifactRequestError extends Error {}

/**
 * Resolve and validate one artifact request.
 * @param {{ cwd: string, input: string, title?: string }} request - session working directory and the model's arguments.
 * @returns {Promise<{ path: string, title: string, bytes: number }>} workspace-relative POSIX path, card title, size.
 */
export async function resolveArtifact({ cwd, input, title }) {
  if (typeof input !== 'string' || input.trim() === '') throw new ArtifactRequestError('path must not be empty')
  let root
  let real
  try {
    root = await realpath(cwd)
    real = await realpath(path.resolve(cwd, input))
  } catch {
    throw new ArtifactRequestError('File not found: ' + input)
  }
  const rel = path.relative(root, real)
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new ArtifactRequestError('The file must be inside the working directory')
  }
  const info = await stat(real)
  if (info.isDirectory()) {
    const { collectFolder } = await import('./folder.js')
    try {
      const { files, ...folder } = await collectFolder({ cwd, input })
      const supplied = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
      return { ...folder, title: supplied || folder.title, kind: 'folder', files }
    } catch (err) {
      if (err instanceof ArtifactRequestError) throw err
      throw new ArtifactRequestError('Could not read the artifact folder')
    }
  }
  if (!/\.html?$/i.test(real)) throw new ArtifactRequestError('Present an HTML file or a folder with index.html')
  if (!info.isFile()) throw new ArtifactRequestError('Not a regular file: ' + input)
  if (info.size > MAX_ARTIFACT_BYTES) {
    throw new ArtifactRequestError('The file is too large (' + info.size + ' bytes; limit ' + MAX_ARTIFACT_BYTES + ')')
  }
  const fallback = path.basename(real, path.extname(real))
  const cleaned = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : ''
  return {
    path: rel.split(path.sep).join('/'),
    title: (cleaned === '' ? fallback : cleaned).slice(0, 80),
    bytes: info.size,
  }
}
