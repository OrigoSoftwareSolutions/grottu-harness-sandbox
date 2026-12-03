/**
 * Where a linked workspace bundle can find DSH's own packages.
 *
 * A bundle installed from a local directory is a symlink, and Node resolves its imports from the real
 * path (inside the workspace), so a bare `import '@deepseek-ai/dsh-tools'` finds nothing. The host
 * process does know where it lives, so these candidates point at the installed package files instead.
 * Pure on purpose: the caller passes the environment in, which keeps it testable.
 */
import path from 'node:path'

/**
 * @param {{ env?: Record<string, string | undefined>, resourcesPath?: string, execPath?: string }} source - process facts.
 * @param {string} packageName - short package folder, such as "dsh-tools".
 * @param {string} entry - file inside the package, such as "lib/index.js".
 * @returns {string[]} absolute candidate file paths in priority order, without duplicates.
 */
export function dshPackageCandidates({ env = {}, resourcesPath, execPath } = {}, packageName, entry) {
  const candidates = []
  // DSH_INSTALL_DIR is the main `dsh` package folder; its sibling packages sit beside it.
  if (env.DSH_INSTALL_DIR) candidates.push(path.resolve(env.DSH_INSTALL_DIR, '..', packageName, entry))
  const scope = (resources) => path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', packageName, entry)
  if (resourcesPath) candidates.push(scope(resourcesPath))
  if (execPath) {
    // Electron layouts: macOS keeps Resources beside MacOS; Windows and Linux keep `resources` beside the executable.
    candidates.push(scope(path.join(path.dirname(execPath), '..', 'Resources')))
    candidates.push(scope(path.join(path.dirname(execPath), 'resources')))
  }
  return [...new Set(candidates.map((candidate) => path.normalize(candidate)))]
}
