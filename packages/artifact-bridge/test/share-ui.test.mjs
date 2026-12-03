// End to end: the real tab (client.js) in jsdom -> real /artifact command -> real service code (dev issuer, disk storage).
//   REACT_DIR=<dir with node_modules/{react,react-dom,jsdom}> node test/share-ui.test.mjs
import { readFileSync } from 'node:fs'
import { readFile, writeFile, mkdtemp, rm, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const REACT_DIR = process.env.REACT_DIR
if (!REACT_DIR) { console.error('Set REACT_DIR'); process.exit(2) }
const req = createRequire(path.join(REACT_DIR, 'package.json'))
const { JSDOM } = req('jsdom')
const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'client.js'), 'utf8')

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
globalThis.window = window; globalThis.document = window.document; globalThis.IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.MessageEvent = window.MessageEvent; globalThis.HTMLElement = window.HTMLElement
const React = req('react'); const { createRoot } = req('react-dom/client'); const { act } = req('react')
window.URL.createObjectURL = () => 'blob:x'; window.URL.revokeObjectURL = () => {}

const { startDevServer, DEV_GROUPS, DEV_USERS } = await import(pathToFileURL(path.join(here, '../../../services/artifact-service/src/dev-server.js')).href)
const { runArtifactCommand } = await import(pathToFileURL(path.join(here, '../commands.js')).href)

let passed = 0, failed = 0
const check = (label, ok, detail) => { if (ok) { passed++; console.log('PASS ' + label) } else { failed++; console.log('FAIL ' + label + (detail ? '  -> ' + detail : '')) } }

let captured
window.__ModuleLoader__ = { load: (m) => { captured = m } }
new Function('window', source)(window)
const plugin = captured.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })
check('module declares remote.commands as well as remote', plugin.inject.includes('remote.commands') && plugin.inject.includes('remote'))

const dict = {}; const slots = []; const opened = []; const commandCalls = []
let selectedSession
const selectionListeners = new Set()
const linkedChats = []
let listedChats = ['viewer-origin']
const mountSession = (id) => { selectedSession = id; for (const listener of selectionListeners) listener() }
let executeCommand = async (sid, line) => { commandCalls.push({ sid, line }); return { ok: true, value: { result: { kind: 'error', text: 'unused here' } } } }
let readWorkspace = async () => ({ ok: false })
const ctx = {
  effect: (fn) => fn(),
  locale: { register: (ns, d) => { dict[ns] = d }, bind: (ns) => (k, p) => (dict[ns].en[k] ?? k).replace(/\{(\w+)\}/g, (_, x) => (p && x in p ? String(p[x]) : '{' + x + '}')) },
  sidebarRightTabs: { register: () => {} },
  sidebarRight: { openTab: (kind, o) => { opened.push({ kind, o }) }, mounted: {
    getSnapshot: () => selectedSession,
    subscribe: (listener) => { selectionListeners.add(listener); return () => selectionListeners.delete(listener) },
  } },
  slots: { inject: (o, fn) => { fn() }, register: (def, component) => { slots.push({ def, component }) } },
  uiWorkspace: { openSession: (id) => { linkedChats.push(id) } },
  sessions: { list: { getSnapshot: () => ({ ids: listedChats }) }, using: async () => { throw new Error('relay must not be used for sharing') } },
  remote: { workspaceFiles: { readBytes: (...args) => readWorkspace(...args) }, commands: { execute: (...args) => executeCommand(...args) } },
}
plugin.apply(ctx)
const slot = slots.find((s) => s.def.name === 'sidebar.right.pane.tab')
const face = slot.def.inject('session-1')
check('tab face carries the command channel and an opener', typeof face.runCommand === 'function' && typeof face.openArtifact === 'function')
await face.runCommand('/artifact {"op":"refresh"}')
check('runCommand goes to remote.commands.execute for this session, with no attachments', commandCalls.length === 1 && commandCalls[0].sid === 'session-1')
face.openArtifact('x.html')
check('openArtifact opens another artifact tab by path', opened.at(-1).kind === 'artifact' && opened.at(-1).o.params.path === 'x.html')
commandCalls.length = 0

const root = await mkdtemp(path.join(os.tmpdir(), 'shareui-'))
const dev = await startDevServer({ dataDir: path.join(root, 'svc') })
const HTML = '<!doctype html><title>Board</title><h1>Rev C</h1>'

const pendingCommands = []
async function workspace(user) {
  const cwd = await mkdtemp(path.join(root, user + '-'))
  await writeFile(path.join(cwd, 'board.html'), HTML)
  const calls = []
  let refresh
  const actions = { bindCommands: (commands) => { refresh = commands.refresh; return () => { refresh = undefined } } }
  const props = (tabPath) => ({
    t: ctx.locale.bind('artifactBridge'),
    relay: async () => { throw new Error('relay must not be used') },
    readFile: async (file) => { try { return { ok: true, value: { data: new Uint8Array(await readFile(path.join(cwd, file))) } } } catch { return { ok: false, error: { message: 'missing' } } } },
    runCommand: (line) => {
      calls.push(line)
      const m = /^\/artifact (.*)$/.exec(line)
      const call = runArtifactCommand({ rawInput: m[1], cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user }) })
        .then((result) => ({ ok: true, value: { commandId: 'c', result } }))
      pendingCommands.push(call)
      return call
    },
    openArtifact: (p) => { opened.push({ p }) },
    useTabInfo: () => ({ tab: { navigation: { params: { path: tabPath } }, signal: new AbortController().signal, actions } }),
  })
  return { cwd, calls, props, refresh: () => refresh() }
}

const container = window.document.getElementById('root')
const rt = createRoot(container)
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 30)) }) }
const mount = async (props) => { await act(async () => { rt.render(React.createElement(slot.component, props)) }); await flush() }
const qa = (s) => [...container.querySelectorAll(s)]
const q = (s) => container.querySelector(s)
const btn = (label) => qa('button').find((b) => b.textContent === label)
const interact = async (fn) => {
  await act(async () => { fn(); await Promise.all(pendingCommands.splice(0)) })
  await flush()
}
const click = (el) => interact(() => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })))
const text = () => { const c = container.cloneNode(true); c.querySelectorAll('style').forEach((n) => n.remove()); return c.textContent }
const type = async (el, value) => {
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    set.call(el, value); el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

try {
  // ---- Alice shares a file
  const alice = await workspace('alice')
  await mount(alice.props('board.html'))
  check('unshared file: bar says Not shared and offers Share…', text().includes('Not shared') && !!btn('Share…') && !btn('Sharing…'))
  check('the page itself is still rendered', !!q('iframe') && q('iframe').getAttribute('sandbox') === 'allow-scripts')
  check('nothing is sent to the service just by looking', alice.calls.length === 0 || alice.calls.every((c) => !c.includes('"op":"share"')))
  await click(btn('Share…'))
  check('opening the panel fetches the directory once (refresh) and shows people and groups', alice.calls.some((c) => c.includes('"op":"refresh"')) && qa('.ab-person').length >= 5, String(qa('.ab-person').length))
  check('you are not offered yourself', !qa('.ab-person').some((p) => p.textContent.includes('Alice Hardware')))
  check('groups are labelled, people show their address', text().includes('Hardware department · group') && text().includes('bob@dev.local'))
  check('default scope is "Only people I choose"', qa('input[type=radio]')[0].checked === true)
  await type(q('.ab-find'), 'hard')
  check('the find box filters the list', qa('.ab-person').length === 2 && text().includes('Hardware department') && !text().includes('Carol'), qa('.ab-person').map((p) => p.textContent).join('|'))
  await type(q('.ab-find'), 'zzz')
  check('no match shows a message', text().includes('No matching people'))
  await type(q('.ab-find'), '')
  const hw = qa('.ab-person').find((p) => p.textContent.includes('Hardware department'))
  await click(hw.querySelector('input'))
  check('ticking a group checks it', qa('.ab-person').find((p) => p.textContent.includes('Hardware department')).querySelector('input').checked)
  const groupRole = hw.querySelector('select')
  check('a newly selected group defaults to Viewer', groupRole?.value === 'viewer' && groupRole.getAttribute('aria-label') === 'Permission for Hardware department')
  const carolRow = qa('.ab-person').find((p) => p.textContent.includes('Carol DevOps'))
  await click(carolRow.querySelector('input'))
  await act(async () => {
    const selector = carolRow.querySelector('select')
    selector.value = 'editor'
    selector.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  check('choosing Editor leaves the person selected and the group unchanged', carolRow.querySelector('select').value === 'editor' && carolRow.querySelector('input').checked && groupRole.value === 'viewer')
  const callsBefore = alice.calls.length
  await click(btn('Share'))
  const shareLine = alice.calls.slice(callsBefore).find((c) => c.includes('"op":"share"'))
  const shareOp = JSON.parse(shareLine.slice('/artifact '.length))
  check('Share sends the selected group as Viewer and Carol as Editor', shareOp.path === 'board.html' && shareOp.scope === 'private' && shareOp.acl.length === 2 && shareOp.acl.some((e) => e.type === 'group' && e.id === DEV_GROUPS[0].oid && e.role === 'viewer') && shareOp.acl.some((e) => e.type === 'user' && e.role === 'editor'))
  check('the panel closes and the bar now shows it is shared with chosen people', !q('.ab-panel [role=group]') && text().includes('Shared with the people you chose') && !!btn('Sharing…'), text())

  // ---- Bob sees a view-only copy
  const bob = await workspace('bob')
  const sharedId = JSON.parse(await readFile(path.join(alice.cwd, '.grotta/last-result.json'), 'utf8')).data.id
  await runArtifactCommand({ rawInput: JSON.stringify({ op: 'open', id: sharedId }), cwd: bob.cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user: 'bob' }) })
  const copyPath = `.grotta/shared/${sharedId}/v1.html`
  await mount(bob.props(copyPath))
  check('a shared copy: says who shared it, view only, and offers only Get latest', text().includes('Shared by Alice Hardware · view only') && !!btn('Get latest') && !btn('Share…') && !btn('Sharing…'), text())
  check('the copy renders in the sandbox like any artifact', !!q('iframe'))

  const carol = await workspace('carol')
  await runArtifactCommand({ rawInput: JSON.stringify({ op: 'open', id: sharedId }), cwd: carol.cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user: 'carol' }) })
  await mount(carol.props(copyPath))
  check('the editor sees the Editor badge but not owner sharing controls', text().includes('Shared by Alice Hardware · Editor access') && !!btn('Get latest') && !btn('Sharing…'))

  // ---- Alice edits and updates; Bob fetches the latest
  await writeFile(path.join(alice.cwd, 'board.html'), HTML + '<p>edit</p>')
  await mount(alice.props('board.html'))
  await click(btn('Sharing…'))
  check('managing a shared file starts from its current access', qa('input[type=radio]')[0].checked && qa('.ab-person').find((p) => p.textContent.includes('Hardware department')).querySelector('input').checked)
  check('reopening Sharing restores the saved Editor grant', qa('.ab-person').find((p) => p.textContent.includes('Carol DevOps')).querySelector('select')?.value === 'editor')
  await click(btn('Update'))
  check('Update publishes version 2 without creating another artifact', JSON.parse(await readFile(path.join(alice.cwd, '.grotta/state.json'), 'utf8')).mine[0].latest_version === 2)
  await mount(bob.props(copyPath))
  opened.length = 0
  await click(btn('Get latest'))
  check('Get latest fetches version 2 and opens it in a new tab', opened.at(-1)?.p === `.grotta/shared/${sharedId}/v2.html` && (await readFile(path.join(bob.cwd, `.grotta/shared/${sharedId}/v2.html`), 'utf8')).includes('edit'), JSON.stringify(opened.at(-1)))

  // ---- a co-owner manages roles from a downloaded copy, without publishing it
  await mount(alice.props('board.html'))
  await click(btn('Sharing…'))
  const roleFor = (name) => qa('.ab-person').find((p) => p.textContent.includes(name))?.querySelector('select')
  const selectRole = (name, role) => interact(() => {
    const roleSelect = roleFor(name)
    roleSelect.value = role
    roleSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  check('the Co-owner role is available only for people', Boolean(roleFor('Carol DevOps')?.querySelector('option[value="owner"]')) && !roleFor('Hardware department')?.querySelector('option[value="owner"]'))
  await selectRole('Carol DevOps', 'owner')
  await click(btn('Update'))
  await runArtifactCommand({ rawInput: JSON.stringify({ op: 'open', id: sharedId }), cwd: carol.cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user: 'carol' }) })
  await mount(carol.props(`.grotta/shared/${sharedId}/v2.html`))
  check('the co-owner sees Sharing and Get latest without Share', text().includes('Owner access') && !!btn('Sharing…') && !!btn('Get latest') && !btn('Share…'))
  await click(btn('Sharing…'))
  check('the downloaded co-owner panel offers Save access, never Update or Stop sharing', Boolean(btn('Save access')) && !btn('Update') && !btn('Stop sharing'))
  await click(qa('.ab-person').find((p) => p.textContent.includes('Dave DevOps')).querySelector('input'))
  await selectRole('Dave DevOps', 'owner')
  const changesBefore = carol.calls.length
  await click(btn('Save access'))
  const change = JSON.parse(carol.calls[changesBefore].slice('/artifact '.length))
  check('co-owner changes target the opened artifact ID without uploading the cached copy', change.op === 'access' && change.id === sharedId && !Object.hasOwn(change, 'path'))
  const coOwned = JSON.parse(await readFile(path.join(carol.cwd, '.grotta/state.json'), 'utf8')).mine.find((a) => a.id === sharedId)
  check('both co-owner grants are saved without a new version or deletion authority', coOwned.latest_version === 2 && coOwned.can_delete === false && DEV_USERS.slice(2).every((user) => coOwned.acl.some((a) => a.role === 'owner' && a.id === user.oid)))

  // ---- scope switch hides the picker; saving makes it company-wide
  await mount(alice.props('board.html'))
  await click(btn('Sharing…'))
  await click(qa('input[type=radio]')[1])
  check('choosing the company hides the people picker', !q('.ab-find'))
  await click(btn('Update'))
  check('the bar then says everyone in the company', text().includes('everyone in the company'), text())
  const orgOwned = JSON.parse(await readFile(path.join(alice.cwd, '.grotta/state.json'), 'utf8')).mine.find((a) => a.id === sharedId)
  check('company-wide visibility keeps existing co-owners', orgOwned.scope === 'org' && orgOwned.acl.filter((a) => a.role === 'owner').length === 2)

  // ---- stopping needs two clicks
  await click(btn('Sharing…'))
  const stopCalls = alice.calls.length
  await click(btn('Stop sharing'))
  check('first click on Stop sharing only asks for confirmation', alice.calls.length === stopCalls && !!btn('Click again to stop sharing and delete it'))
  await click(btn('Click again to stop sharing and delete it'))
  check('second click deletes it; bar returns to Not shared', alice.calls.at(-1).includes('"op":"stop"') || alice.calls.some((c) => c.includes('"op":"stop"')))
  await mount(alice.props('board.html'))
  check('after stopping, the file shows as unshared again', text().includes('Not shared') && !!btn('Share…'))

  // ---- a non-publisher gets a readable refusal and the panel stays open
  const bobWs = await workspace('bob')
  await mount(bobWs.props('board.html'))
  await click(btn('Share…'))
  await click(btn('Share'))
  check('refusal text appears in the panel, nothing crashes', text().includes('publishing requires the artifact publisher role') && !!q('.ab-msg-err'), text())

  // ---- the page cannot reach the sharing command
  const before = alice.calls.length
  await mount(alice.props('board.html'))
  const frame = q('iframe')
  for (const data of [{ __ab: true, id: 1, type: 'call', tool: '/artifact', args: { op: 'share' } }, { __ab: true, id: 2, type: 'call', tool: 'mcp__x__y', args: {} }, { __ab: true, id: 3, type: 'share' }]) {
    await act(async () => { window.dispatchEvent(new window.MessageEvent('message', { data, source: frame.contentWindow })) })
  }
  check('messages from the page never run a sharing command', alice.calls.slice(before).every((c) => !c.includes('"op":"share"') && !c.includes('"op":"stop"')))

  // ---- hostile state.json cannot inject UI or commands
  const evil = await workspace('alice')
  await mount(evil.props('board.html'))
  await mkdir(path.join(evil.cwd, '.grotta'), { recursive: true })
  await writeFile(path.join(evil.cwd, '.grotta/state.json'), JSON.stringify({ version: 1, mine: [{ id: 'aAAAAAAAAAAAAAAAA', name: '<img src=x onerror=alert(1)>', path: 'board.html', role: 'owner', scope: 'org', acl: [] }], shared: [], directory: [], user: null }))
  await mount(evil.props('board.html'))
  check('a doctored state file is shown only as text and never becomes markup', !q('img') && text().includes('everyone in the company'))

  // ---- a local folder published under an alias keeps the same sharing identity
  const owner = await workspace('alice')
  await mkdir(path.join(owner.cwd, 'dashboard', 'css'), { recursive: true })
  await writeFile(path.join(owner.cwd, 'dashboard', 'index.html'), '<link rel="stylesheet" href="css/main.css"><h1>Folder</h1>')
  const stylesheet = path.join(owner.cwd, 'dashboard', 'css', 'main.css')
  await writeFile(stylesheet, 'h1{color:red}')
  const alias = './dashboard/'
  const stage = await runArtifactCommand({ rawInput: JSON.stringify({ op: 'preview', path: alias }), cwd: owner.cwd, settings: () => { throw new Error('preview must not require a service') } })
  check('local folder preview generation does not require SSO or a service', stage.kind === 'success')
  await mount(owner.props(alias))
  check('a folder and its local stylesheet render in the same Artifact tab', Boolean(q('iframe')) && Boolean(btn('Share…')))
  await writeFile(stylesheet, 'h1{color:blue}')
  await interact(owner.refresh)
  const { createHash } = await import('node:crypto')
  const key = createHash('sha256').update(alias).digest('hex')
  const staged = JSON.parse(await readFile(path.join(owner.cwd, '.grotta/previews', key + '.json'), 'utf8'))
  check('Refresh takes a new snapshot of the edited assets', owner.calls.some((line) => line.includes('"op":"preview"')) && staged.files.find((f) => f.path === 'css/main.css').data === Buffer.from('h1{color:blue}').toString('base64'))
  await click(btn('Share…'))
  await click(btn('Share'))
  check('a shared folder opened by an alias shows Sharing, not Not shared', Boolean(btn('Sharing…')) && text().includes('only you'))

  // ---- Artifact catalog: proper sidebar seat, offline local open, authorized shared open.
  const librarySlot = slots.find((s) => s.def.name === 'sidebar.session.action' && s.def.id === 'grotta-artifacts')
  check('the library registers a sidebar decoration without replacing Workspaces', Boolean(librarySlot) && !slots.some((s) => s.def.name === 'sidebar.workspaces'))
  const libraryFace = librarySlot.def.inject()
  const viewer = await workspace('bob')
  const recipient = DEV_USERS.find((u) => u.name === 'Bob Hardware')
  const sharedResult = await runArtifactCommand({
    cwd: owner.cwd, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user: 'alice' }),
    rawInput: JSON.stringify({ op: 'share', path: 'board.html', name: 'Shared board', acl: [{ type: 'user', id: recipient.oid, role: 'viewer' }] }),
  })
  check('test owner can share a source with the library recipient', sharedResult.kind === 'success')
  const sharedForLibrary = JSON.parse(await readFile(path.join(owner.cwd, '.grotta/last-result.json'), 'utf8')).data.id
  const runViewer = (rawInput, sessionId) => runArtifactCommand({ cwd: viewer.cwd, rawInput, sessionId, linksDir: path.join(root, 'links'), settings: async () => ({ mode: 'dev', url: dev.url, user: 'bob' }) })
  await runViewer(JSON.stringify({ op: 'local-open', path: 'board.html' }), 'viewer-origin')
  const reads = []
  const ops = []
  readWorkspace = async (sid, file, opts) => {
    reads.push({ sid, file, opts })
    try { return { ok: true, value: { data: new Uint8Array(await readFile(path.join(viewer.cwd, file))), eof: true } } }
    catch { return { ok: false } }
  }
  executeCommand = (sid, line) => {
    ops.push({ sid, line })
    const call = runViewer(line.slice('/artifact '.length), sid).then((result) => ({ ok: true, value: { result } }))
    pendingCommands.push(call)
    return call
  }
  const renderLibrary = (wide) => act(async () => {
    rt.render(React.createElement(librarySlot.component, { ...libraryFace, wide, t: ctx.locale.bind('artifactBridge') }, React.createElement('button', null, 'New Session')))
  })
  await renderLibrary(true)
  check('the library preserves New Session and explains the empty selection', Boolean(btn('New Session')) && text().includes('Open a workspace session'))
  await interact(() => mountSession('viewer-1'))
  check('local entries appear without contacting the sharing service', Boolean(btn('board')) && ops.length === 0 && reads[0].sid === 'viewer-1' && reads[0].opts.range.length === 512 * 1024 + 1)
  const localChat = q('button[aria-label="Open chat for board"]')
  await click(localChat)
  check('Open chat navigates to the original chat, independent of preview', linkedChats.join() === 'viewer-origin' && ops.length === 0)
  listedChats = []
  await click(localChat)
  check('unavailable chat links never navigate and give feedback', linkedChats.length === 1 && text().includes('The linked chat is no longer available.'))
  listedChats = ['viewer-origin', 'viewer-1']
  await click(btn('board'))
  check('clicking a local entry sends local-open and navigates to the validated path', ops.at(-1).line.includes('"op":"local-open"') && opened.at(-1).o?.params.path === 'board.html')
  check('shared entries are not shown before an authenticated refresh', !btn('Shared board'))
  await click(btn('Refresh shared artifacts'))
  check('authenticated refresh shows the incoming artifact', Boolean(btn('Shared board')) && text().includes('Shared with you'))
  await click(btn('Shared board'))
  check('clicking an incoming artifact opens the verified downloaded copy', ops.at(-1).line.includes('"op":"shared-open"') && opened.at(-1).o?.params.path === `.grotta/shared/${sharedForLibrary}/v1.html`)
  check('a first shared open links to this viewer’s current chat', btn('Shared board').closest('li').textContent.includes('Current chat'))

  let finishOpen
  executeCommand = () => new Promise((resolve) => { finishOpen = () => resolve({ ok: true, value: { result: { kind: 'success', text: 'ARTIFACT-PATH "board.html"' } } }) })
  const countBeforeSwitch = opened.length
  await click(btn('board'))
  await interact(() => mountSession('another-session'))
  await interact(finishOpen)
  check('switching sessions clears shared rows and prevents late tab opens', opened.length === countBeforeSwitch && !btn('Shared board'))
  await renderLibrary(false)
  check('the collapsed rail keeps New Session but not the expanded library', Boolean(btn('New Session')) && !q('.ab-library'))
} finally {
  await act(async () => { rt.unmount() })
  await dev.close()
  await rm(root, { recursive: true, force: true })
}
console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
