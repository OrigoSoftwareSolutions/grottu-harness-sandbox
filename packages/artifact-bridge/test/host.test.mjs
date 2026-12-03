// Host-side tests: present.js against real temp directories, and index.js registered through the REAL
// defineTool from the installed DSH. Must run under the app's own runtime so the DSH package resolves:
//   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/host.test.mjs
import { mkdtemp, mkdir, writeFile, symlink, truncate, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const bundle = path.join(here, '..')
// The installed app: DSH_APP if set, else the usual folders, else Spotlight by bundle id.
function findApp() {
  if (process.env.DSH_APP) return process.env.DSH_APP
  for (const c of ['/Applications/DeepSeek Harness.app', path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app')]) if (existsSync(c)) return c
  try { return execFileSync('mdfind', ["kMDItemCFBundleIdentifier == 'com.deepseek.dsh'"], { encoding: 'utf8' }).split('\n').filter(Boolean)[0] } catch { return undefined }
}
const APP = findApp()
if (!APP) { console.log('SKIP host tests: DeepSeek Harness not found (set DSH_APP)'); process.exit(0) }
const DSH_TOOLS = path.join(APP, 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')

let passed = 0
let failed = 0
function check(label, ok, detail) {
  if (ok) { passed += 1; console.log('PASS ' + label) } else { failed += 1; console.log('FAIL ' + label + (detail ? '  -> ' + detail : '')) }
}
async function rejects(promise) { try { await promise; return null } catch (error) { return error } }

const sandbox = await mkdtemp(path.join(tmpdir(), 'ab-host-'))
try {
  const cwd = path.join(sandbox, 'work')
  const outside = path.join(sandbox, 'outside')
  await mkdir(path.join(cwd, 'sub'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(cwd, 'page.html'), '<h1>hi</h1>')
  await writeFile(path.join(cwd, 'sub', 'deep.htm'), '<p>deep</p>')
  await writeFile(path.join(cwd, 'notes.txt'), 'text')
  await writeFile(path.join(outside, 'secret.html'), '<p>secret</p>')
  await mkdir(path.join(cwd, 'folder.html'))
  await symlink(path.join(outside, 'secret.html'), path.join(cwd, 'link.html'))
  await symlink(outside, path.join(cwd, 'outlink'))
  await symlink(path.join(cwd, 'page.html'), path.join(cwd, 'inner-link.html'))
  await writeFile(path.join(cwd, 'big.html'), '')
  await truncate(path.join(cwd, 'big.html'), 2 * 1024 * 1024 + 1)
  const cwdLink = path.join(sandbox, 'cwd-link')
  await symlink(cwd, cwdLink)

  // ------------------------------------------------------------ present.js
  const { resolveArtifact, ArtifactRequestError, MAX_ARTIFACT_BYTES } = await import(pathToFileURL(path.join(bundle, 'present.js')).href)

  const ok = await resolveArtifact({ cwd, input: 'page.html' })
  check('present: relative html is accepted with size and default title', ok.path === 'page.html' && ok.title === 'page' && ok.bytes === 11)
  const deep = await resolveArtifact({ cwd, input: 'sub/deep.htm', title: '  My   deep\npage  ' })
  check('present: nested .htm path is POSIX and the title is cleaned', deep.path === 'sub/deep.htm' && deep.title === 'My deep page')
  const abs = await resolveArtifact({ cwd, input: path.join(cwd, 'page.html') })
  check('present: absolute path inside the workspace is returned relative', abs.path === 'page.html')
  const viaLink = await resolveArtifact({ cwd: cwdLink, input: 'page.html' })
  check('present: a symlinked working directory still works', viaLink.path === 'page.html')
  const inner = await resolveArtifact({ cwd, input: 'inner-link.html' })
  check('present: a symlink that stays inside the workspace resolves to its target', inner.path === 'page.html')
  check('present: long titles are cut to 80 characters', (await resolveArtifact({ cwd, input: 'page.html', title: 'x'.repeat(200) })).title.length === 80)
  check('present: blank title falls back to the file name', (await resolveArtifact({ cwd, input: 'page.html', title: '   ' })).title === 'page')

  const expectError = async (label, request, pattern) => {
    const error = await rejects(resolveArtifact(request))
    check(label, error instanceof ArtifactRequestError && pattern.test(error.message), error ? error.constructor.name + ': ' + error.message : 'did not throw')
  }
  await expectError('present: empty path refused', { cwd, input: '   ' }, /must not be empty/)
  await expectError('present: missing file refused', { cwd, input: 'nope.html' }, /File not found/)
  await expectError('present: parent traversal refused', { cwd: path.join(cwd, 'sub'), input: '../../outside/secret.html' }, /inside the working directory/)
  await expectError('present: absolute path outside the workspace refused', { cwd, input: path.join(outside, 'secret.html') }, /inside the working directory/)
  await expectError('present: symlink escaping the workspace refused', { cwd, input: 'link.html' }, /inside the working directory/)
  await expectError('present: file reached through a symlinked directory refused', { cwd, input: 'outlink/secret.html' }, /inside the working directory/)
  await expectError('present: the workspace folder itself refused', { cwd, input: '.' }, /inside the working directory/)
  await expectError('present: non-html extension refused', { cwd, input: 'notes.txt' }, /HTML file or a folder/)
  await expectError('present: a directory without index.html refused', { cwd, input: 'folder.html' }, /index.html|1–128 files/)
  await expectError('present: oversized file refused', { cwd, input: 'big.html' }, /too large/)
  check('present: size limit constant is 2 MiB', MAX_ARTIFACT_BYTES === 2 * 1024 * 1024)

  // ------------------------------------------------------------ index.js with the real defineTool
  const dsh = await import(pathToFileURL(DSH_TOOLS).href)
  check('dsh-tools exports the helpers the tool uses', typeof dsh.defineTool === 'function' && typeof dsh.ToolArgsError === 'function' && typeof dsh.ToolContextUnavailableError === 'function')

  // ---------------------------------------------------------- locate.js
  const { dshPackageCandidates } = await import(pathToFileURL(path.join(bundle, 'locate.js')).href)
  const fake = dshPackageCandidates({ env: { DSH_INSTALL_DIR: '/opt/dsh/node_modules/@deepseek-ai/dsh' }, resourcesPath: '/opt/res', execPath: '/opt/app/MacOS/app' }, 'dsh-tools', 'lib/index.js')
  check('locate: DSH_INSTALL_DIR points at the sibling package first', fake[0] === '/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js')
  check('locate: resourcesPath candidate follows', fake[1] === '/opt/res/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js')
  check('locate: execPath layouts for macOS and Windows/Linux are included', fake.includes('/opt/app/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js') && fake.includes('/opt/app/MacOS/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
  check('locate: empty input yields no candidates and no crash', dshPackageCandidates({}, 'dsh-tools', 'lib/index.js').length === 0 && dshPackageCandidates(undefined, 'dsh-tools', 'lib/index.js').length === 0)
  check('locate: duplicates are removed', new Set(fake).size === fake.length)
  const live = dshPackageCandidates({ env: process.env, resourcesPath: process.resourcesPath, execPath: process.execPath }, 'dsh-tools', 'lib/index.js')
  const { existsSync } = await import('node:fs')
  check('locate: at least one live candidate exists in this installation', live.some((file) => existsSync(file)), live.join(' | '))

  // The bug this guards against: a bare import cannot resolve from a linked bundle's real path.
  const byName = await rejects(import('@deepseek-ai/dsh-tools'))
  check('by-name import fails from outside the installation (reproduces the install failure)', byName && /Cannot find package/.test(byName.message), byName && byName.message.split('\n')[0])

  // Load a copy of index.js from a temp dir, as an unrelated location. Only the relative imports are
  // rewritten; the dsh-tools import is left alone so the fallback path is what loads the real package.
  const source = await readFile(path.join(bundle, 'index.js'), 'utf8')
  const rewritten = source
    .replace("'./present.js'", JSON.stringify(pathToFileURL(path.join(bundle, 'present.js')).href))
    .replace("'./locate.js'", JSON.stringify(pathToFileURL(path.join(bundle, 'locate.js')).href))
    .replace("'./commands.js'", JSON.stringify(pathToFileURL(path.join(bundle, 'commands.js')).href))
    .replace("'./folder.js'", JSON.stringify(pathToFileURL(path.join(bundle, 'folder.js')).href))
    .replace("'./catalog.js'", JSON.stringify(pathToFileURL(path.join(bundle, 'catalog.js')).href))
  check('index.js: relative imports rewritten, the dsh-tools import untouched', rewritten !== source && !rewritten.includes("'./present.js'") && !rewritten.includes("'./locate.js'") && rewritten.includes("import('@deepseek-ai/dsh-tools')") && !rewritten.includes("'./commands.js'"))
  const copy = path.join(sandbox, 'index.copy.mjs')
  await writeFile(copy, rewritten)
  const host = await import(pathToFileURL(copy).href)

  check('host plugin declares the services it needs', host.inject.includes('tools') && host.inject.includes('workingDirectory'))
  const registered = []
  const ensureCalls = []
  const ctx = {
    tools: { register: (definition, options) => { registered.push({ definition, options }); return () => {} } },
    workingDirectory: { ensure: async (agent, signal) => { ensureCalls.push(agent); return cwd } },
    // Strict: only the optional-injection hook exists. Anything else the host touches throws.
    inject: (names, callback) => { injected.push({ names, callback }) },
  }
  const injected = []
  host.apply(ctx)
  check('exactly one tool registered, named present_artifact', registered.length === 1 && registered[0].definition.name === 'present_artifact')
  check('the command service is requested optionally, not required', injected.length === 1 && injected[0].names.join() === 'commands' && !host.inject.includes('commands'))
  const commands = []
  injected[0].callback({ commands: { register: (definition) => { commands.push(definition); return () => {} } } })
  check('/artifact is registered as a human command, not an agent tool', commands.length === 1 && commands[0].name === 'artifact' && registered.length === 1)
  process.env.DSH_PROFILE_DIR = path.join(sandbox, 'empty-profile') // no settings file here, whatever the real profile holds
  const cmdAgent = { id: 'agent-2' }
  const unconfigured = await commands[0].handler({ agent: cmdAgent, rawInput: '{"op":"refresh"}', signal: new AbortController().signal })
  check('without a settings file the command reports how to set sharing up, and does not crash', unconfigured.kind === 'error' && /not set up|artifact-sharing\.json/.test(unconfigured.text), unconfigured.text)
  check('the command resolved the working directory for the calling agent', ensureCalls.at(-1) === cmdAgent)
  ensureCalls.length = 0
  const tool = registered[0].definition
  const schemaText = JSON.stringify(tool.parameters ?? tool.schema ?? tool.inputSchema ?? {})
  check('tool schema has path (required) and title', /"path"/.test(schemaText) && /"title"/.test(schemaText), schemaText.slice(0, 200))
  const desc = tool.description
  check('description teaches the bridge API, the manifest and the request marker', /artifactBridge\.call/.test(desc) && /artifact-manifest\+json/.test(desc) && /\[artifact-bridge request/.test(desc) && /no network/.test(desc))
  check('description stays short enough to be cheap (under 1,400 characters)', desc.length < 1400, String(desc.length))

  const agent = { id: 'agent-1', session: { id: 'chat-original' } }
  const signal = new AbortController().signal
  const value = await tool.execute({ path: 'sub/deep.htm', title: 'Deep' }, { agent, signal })
  check('execute returns path, title and bytes for a valid file', value.path === 'sub/deep.htm' && value.title === 'Deep' && value.bytes === 11)
  check('execute asks the working-directory service for the calling agent', ensureCalls.length === 1 && ensureCalls[0] === agent)
  const rendered = tool.output.render({}, value)
  check('result text names the artifact and does not overclaim', rendered[0].type === 'text' && rendered[0].text.includes('"Deep"') && rendered[0].text.includes('sub/deep.htm'))

  await mkdir(path.join(cwd, 'folder.html', 'assets'))
  await writeFile(path.join(cwd, 'folder.html', 'index.html'), '<h1>Folder</h1>')
  await writeFile(path.join(cwd, 'folder.html', 'assets', 'pixel.bin'), Buffer.from([0, 255]))
  await writeFile(path.join(cwd, 'folder.html', '.env'), 'not part of the artifact')
  const folder = await tool.execute({ path: './folder.html/' }, { agent, signal })
  const { createHash } = await import('node:crypto')
  const previewKey = createHash('sha256').update('./folder.html/').digest('hex')
  const { path: canonical, files: preview } = JSON.parse(await readFile(path.join(cwd, '.grotta', 'previews', previewKey + '.json'), 'utf8'))
  check('folder: the snapshot carries the canonical path for sharing status', canonical === 'folder.html')
  check('folder: the tool stages nested assets and index without dotfiles or model-visible bytes', folder.path === 'folder.html' && !Object.hasOwn(folder, 'files') && preview.length === 2 && preview[0].path === 'assets/pixel.bin' && preview[0].data === 'AP8=' && preview[1].path === 'index.html')
  const catalog = JSON.parse(await readFile(path.join(cwd, '.grotta', 'local-artifacts.json'), 'utf8'))
  check('presented files and folders register their canonical paths and titles', catalog.version === 1 && catalog.artifacts.length === 2 && catalog.artifacts[0].path === 'folder.html' && catalog.artifacts[0].kind === 'folder' && catalog.artifacts[1].path === 'sub/deep.htm' && catalog.artifacts[1].title === 'Deep')
  check('presented artifacts remember their real Session ID, not the agent ID', catalog.artifacts.every((item) => item.sessionId === 'chat-original'))
  await symlink(path.join(cwd, 'page.html'), path.join(cwd, 'folder.html', 'assets', 'symlink.html'))
  await expectError('folder: asset symlink refused even when it stays in workspace', { cwd, input: 'folder.html' }, /symlink/)

  const noAgent = await rejects(tool.execute({ path: 'page.html' }, { signal }))
  check('execute without an agent session throws ToolContextUnavailableError', noAgent instanceof dsh.ToolContextUnavailableError, noAgent && noAgent.constructor.name)
  const badPath = await rejects(tool.execute({ path: 'link.html' }, { agent, signal }))
  check('a refused file surfaces as ToolArgsError with the reason', badPath instanceof dsh.ToolArgsError && /inside the working directory/.test(JSON.stringify(badPath.message ?? badPath.issues ?? badPath)), badPath && String(badPath.message))
  const missing = await rejects(tool.execute({ path: 'nope.html' }, { agent, signal }))
  check('a missing file surfaces as ToolArgsError', missing instanceof dsh.ToolArgsError)
} finally {
  await rm(sandbox, { recursive: true, force: true })
}

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
