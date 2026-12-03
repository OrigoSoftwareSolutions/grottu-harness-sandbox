// Integration test: mounts the real tab body (client.js) with real React inside jsdom.
// react, react-dom and jsdom are NOT dependencies of the bundle; install them into a temp dir and point at it:
//   REACT_DIR=/tmp/some-dir node test/render.test.mjs      (dir must contain node_modules/{react,react-dom,jsdom})
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const REACT_DIR = process.env.REACT_DIR
if (!REACT_DIR) { console.error('Set REACT_DIR to a directory containing node_modules/{react,react-dom,jsdom}'); process.exit(2) }
const req = createRequire(path.join(REACT_DIR, 'package.json'))
const { JSDOM } = req('jsdom')

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(process.env.CLIENT_FILE || path.join(here, '..', 'client.js'), 'utf8')

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
globalThis.window = window
globalThis.document = window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.MessageEvent = window.MessageEvent
globalThis.HTMLElement = window.HTMLElement

// React must load AFTER the DOM globals exist: react-dom decides at import time whether a DOM is
// available, and without it input/change events are silently never delivered (clicks still work).
const React = req('react')
const { createRoot } = req('react-dom/client')
const { act } = req('react')

// Blob URLs: jsdom has none, so stub and record.
let blobCounter = 0
const created = []
const revoked = []
window.URL.createObjectURL = (blob) => { blobCounter += 1; created.push({ url: 'blob:test-' + blobCounter, blob }); return 'blob:test-' + blobCounter }
window.URL.revokeObjectURL = (url) => { revoked.push(url) }
globalThis.URL.createObjectURL = window.URL.createObjectURL
globalThis.URL.revokeObjectURL = window.URL.revokeObjectURL

let passed = 0
let failed = 0
function check(label, ok, detail) {
  if (ok) { passed += 1; console.log('PASS ' + label) } else { failed += 1; console.log('FAIL ' + label + (detail ? '  -> ' + detail : '')) }
}

// ---------------------------------------------------------------- load the module with a fake loader + fake ctx
let captured
window.__ModuleLoader__ = { load: (mod) => { captured = mod } }
new Function('window', source)(window)
check('module registers with the loader under its package id', captured && captured.id === '@origo/artifact-bridge' && typeof captured.factory === 'function')
const plugin = captured.factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
check('module declares every service it touches, including both remote levels', ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'remote', 'remote.workspaceFiles'].every((s) => plugin.inject.includes(s)))

const registrations = { tabTypes: [], slots: [], locale: {} }
const relayCalls = []
const readCalls = []
let relayImpl = async () => ({ kind: 'result', value: { rows: 2 } })
let readImpl = async () => ({ ok: true, value: { data: new TextEncoder().encode('<h1>plain</h1>') } })
const openCalls = []
let openThrows = false
const ctx = {
  sidebarRight: { openTab: (kind, options) => { openCalls.push({ kind, options }); if (openThrows) throw new Error('no session on screen') } },
  effect: (fn) => fn(),
  locale: {
    register: (ns, dict) => { registrations.locale[ns] = dict },
    bind: (ns) => (key, params) => interpolate(registrations.locale[ns].en[key] ?? key, params),
  },
  sidebarRightTabs: { register: (def) => { registrations.tabTypes.push(def) } },
  slots: {
    inject: (owner, fn) => { fn() },
    register: (def, component) => { registrations.slots.push({ def, component }) },
  },
  sessions: {
    using: async (target, options, operation) => {
      relayCalls.push({ target })
      return operation({ binding: { session: { prompt: async () => ({ ok: true }) }, eventSource: { getSnapshot: () => ({ change: { kind: 'append', entries: [] } }), subscribe: () => () => {} } } })
    },
  },
  // Strict like the real framework: a service that the module did not declare in `inject` cannot be read.
  remote: {
    get workspaceFiles() {
      if (!plugin.inject.includes('remote.workspaceFiles')) throw new Error('cannot get property "remote.workspaceFiles" without inject')
      return { readBytes: (sessionId, filePath, opts, signal) => { readCalls.push({ sessionId, filePath }); return readImpl(filePath) } }
    },
  },
}
const strictServices = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'remote']
for (const name of strictServices) {
  const original = ctx[name]
  Object.defineProperty(ctx, name, {
    get() { if (!plugin.inject.includes(name)) throw new Error('cannot get property "' + name + '" without inject'); return original },
  })
}
function interpolate(text, params) { return params ? text.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : '{' + k + '}')) : text }
plugin.apply(ctx)

check('tab type registered with kind and id, and no guide entry (artifacts open from cards only)', registrations.tabTypes.length === 1 && registrations.tabTypes[0].kind === 'artifact' && registrations.tabTypes[0].id === '@origo/artifact-bridge' && registrations.tabTypes[0].guide === undefined)
check('tab title resolves through the locale', registrations.tabTypes[0].title() === 'Artifact')
const slot = registrations.slots.find((entry) => entry.def.name === 'sidebar.right.pane.tab')
check('body registered in sidebar.right.pane.tab under the type id with a locale', slot.def.name === 'sidebar.right.pane.tab' && slot.def.key === '@origo/artifact-bridge' && slot.def.locale === 'artifactBridge')
const injected = slot.def.inject('session-42')
check('injected face exposes relay and readFile', typeof injected.relay === 'function' && typeof injected.readFile === 'function')
await injected.readFile('a.html', new AbortController().signal)
check('readFile goes to workspaceFiles.readBytes with the session id', readCalls[0].sessionId === 'session-42' && readCalls[0].filePath === 'a.html')

// ---------------------------------------------------------------- mount the body
const demoHtml = readFileSync(path.join(here, '..', 'examples', 'bridge-demo.html'), 'utf8')
const fileBytes = (text) => ({ ok: true, value: { data: new TextEncoder().encode(text) } })
readImpl = async () => fileBytes(demoHtml)
readCalls.length = 0

const tabAbort = new AbortController()
let tabParams = { path: 'examples/bridge-demo.html' }
let refreshHandler
let unbound = 0
const tabActions = { bindCommands: (commands) => { refreshHandler = commands.refresh; return () => { unbound += 1 } } }
const readFileProp = (p) => { readCalls.push({ filePath: p }); return readImpl(p) }
const relayProp = (request, opts) => { relayCalls.push({ request }); return relayImpl(request, opts) }
const makeProps = () => ({
  t: ctx.locale.bind('artifactBridge'),
  relay: relayProp,
  readFile: readFileProp,
  useTabInfo: () => ({ tab: { navigation: { params: tabParams }, signal: tabAbort.signal, actions: tabActions } }),
})
const container = window.document.getElementById('root')
const root = createRoot(container)
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)) }) }
const render = async () => { await act(async () => { root.render(React.createElement(slot.component, makeProps())) }); await flush() }
await render()

const q = (sel) => container.querySelector(sel)
const qa = (sel) => [...container.querySelectorAll(sel)]
const button = (label) => qa('button').find((b) => b.textContent === label)
const click = async (el) => { await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }) }
const visibleText = () => { const clone = container.cloneNode(true); clone.querySelectorAll('style').forEach((n) => n.remove()); return clone.textContent.trim() }
const chromeChildren = () => [...q('.ab-root').children].filter((child) => child.tagName !== 'STYLE')

let frame = q('iframe')
const posted = []
const captureFrame = () => { frame = q('iframe'); if (frame) frame.contentWindow.postMessage = (data, origin) => { posted.push({ data, origin }) } }
captureFrame()
const send = async (data, source) => { await act(async () => { window.dispatchEvent(new window.MessageEvent('message', { data, source: source ?? frame.contentWindow })) }) }

check('the tab reads the file named by its path param', readCalls.length === 1 && readCalls[0].filePath === 'examples/bridge-demo.html')
check('iframe rendered with sandbox="allow-scripts" and nothing else', frame && frame.getAttribute('sandbox') === 'allow-scripts')
check('iframe has no allow-same-origin / popups / forms / top-navigation', !/same-origin|popups|forms|top-navigation|modals/.test(frame.getAttribute('sandbox')))
check('iframe source is a blob URL of the built document', frame.getAttribute('src') === 'blob:test-1')
const doc1 = await created[0].blob.text()
check('built document carries the CSP before artifact scripts and the shim', doc1.indexOf('Content-Security-Policy') < doc1.indexOf('Artifact bridge demo') && doc1.includes('window.artifactBridge'))

// ---- the end user sees the site and nothing else
check('the tab draws nothing but the iframe (no toolbar, panels or controls)', chromeChildren().length === 1 && chromeChildren()[0].tagName === 'IFRAME')
check('no buttons, inputs, text areas or disclosure widgets in the tab', qa('button').length === 0 && qa('input').length === 0 && qa('textarea').length === 0 && qa('details').length === 0)
check('the tab shows no text of its own', visibleText() === '', visibleText())
for (const phrase of ['Sandboxed', 'No tools declared', 'Declared tools', 'Edit HTML', 'Bridge activity', 'Re-run', 'Manifest ignored']) {
  check('developer text never shown: "' + phrase + '"', !container.textContent.includes(phrase))
}
check('the refresh command is bound to the tab', typeof refreshHandler === 'function')

// ---- bridge protocol through the real iframe window
await send({ __ab: true, id: 1, type: 'ping' })
check('ping from the iframe is answered into that iframe only', posted.length === 1 && posted[0].data.__ab === true && posted[0].data.id === 1 && posted[0].data.ok === true && posted[0].data.value.bridge === 'artifact-bridge/0.1')
await send({ __ab: true, id: 2, type: 'ping' }, window)
check('messages from any other window are ignored', posted.length === 1)
await send({ __ab: true, id: 3, type: 'call', tool: 'mcp__artifacts__publish', args: {} })
check('undeclared tool is rejected with no consent card and no relay', posted.length === 2 && posted[1].data.ok === false && q('[role=alertdialog]') === null && relayCalls.filter((c) => c.request).length === 0)

await send({ __ab: true, id: 4, type: 'call', tool: 'mcp__artifacts__list', args: { q: 'x' } })
let card = q('[role=alertdialog]')
check('declared tool call shows the permission prompt with tool and arguments', card && card.textContent.includes('mcp__artifacts__list') && card.textContent.includes('"q": "x"'))
check('the permission prompt is host UI outside the iframe', card && !frame.contains(card) && card.parentElement === q('.ab-root'))
check('the prompt is the only chrome besides the iframe', chromeChildren().length === 2)
check('nothing was relayed before the user decides', relayCalls.filter((c) => c.request).length === 0)

await click(button('Deny'))
await flush()
check('Deny clears the prompt and replies with an error', q('[role=alertdialog]') === null && posted.at(-1).data.id === 4 && posted.at(-1).data.ok === false && /denied/i.test(posted.at(-1).data.error))
check('Deny never reached the relay', relayCalls.filter((c) => c.request).length === 0)
check('after deciding the tab is back to the iframe only', chromeChildren().length === 1 && visibleText() === '')

relayImpl = async () => ({ kind: 'result', value: { rows: 2 } })
await send({ __ab: true, id: 5, type: 'call', tool: 'mcp__artifacts__list', args: {} })
await click(button('Allow once'))
await flush()
check('Allow once relays exactly once and returns the result to the iframe', relayCalls.filter((c) => c.request).length === 1 && posted.at(-1).data.id === 5 && posted.at(-1).data.ok === true && posted.at(-1).data.value.rows === 2)
check('relay request carries tool, args and a request id', /^ab-[0-9a-f]{12}$/.test(relayCalls.find((c) => c.request).request.id) && relayCalls.find((c) => c.request).request.tool === 'mcp__artifacts__list')
check('bridge activity is not shown to the user', !container.textContent.includes('Bridge activity') && visibleText() === '')

await send({ __ab: true, id: 6, type: 'call', tool: 'mcp__artifacts__list', args: {} })
check('Allow once asks again on the next call', q('[role=alertdialog]') !== null)
relayImpl = async () => ({ kind: 'error', message: 'Not signed in' })
await click(button('Allow while open'))
await flush()
check('agent-reported error is delivered to the iframe as a failure', posted.at(-1).data.id === 6 && posted.at(-1).data.ok === false && posted.at(-1).data.error === 'Not signed in')

relayImpl = async () => ({ kind: 'result', value: [1] })
await send({ __ab: true, id: 7, type: 'call', tool: 'mcp__artifacts__list', args: {} })
await flush()
check('Allow while open skips the prompt on later calls', q('[role=alertdialog]') === null && posted.at(-1).data.id === 7 && posted.at(-1).data.ok === true)

// ---------------------------------------------------------------- refresh re-reads and restarts the page
const readsBeforeRefresh = readCalls.length
const createdBeforeRefresh = created.length
await act(async () => { refreshHandler() })
await flush()
captureFrame()
check('refresh re-reads the file', readCalls.length === readsBeforeRefresh + 1 && readCalls.at(-1).filePath === 'examples/bridge-demo.html')
check('refresh restarts the page even when the file is unchanged, and revokes the old blob URL', created.length === createdBeforeRefresh + 1 && revoked.includes('blob:test-1') && frame.getAttribute('src') !== 'blob:test-1')
const relayBeforeAsk = relayCalls.filter((c) => c.request).length
await send({ __ab: true, id: 1, type: 'call', tool: 'mcp__artifacts__list', args: {} })
check('a restarted page forgets "allow while open"', q('[role=alertdialog]') !== null)
await click(button('Deny'))
await flush()
check('and the denied call is not relayed', relayCalls.filter((c) => c.request).length === relayBeforeAsk)

// ---------------------------------------------------------------- a different path loads a different page
tabParams = { path: 'plain.html' }
readImpl = async () => fileBytes('<h1>plain page</h1>')
const createdBeforeSwitch = created.length
await render()
captureFrame()
const doc2 = await created.at(-1).blob.text()
check('a new path loads that file into a fresh sandboxed page', created.length === createdBeforeSwitch + 1 && doc2.includes('<h1>plain page</h1>') && doc2.includes('Content-Security-Policy'))
check('the old page was revoked', revoked.includes(created.at(-2).url))
await send({ __ab: true, id: 1, type: 'call', tool: 'mcp__artifacts__list', args: {} })
check('a page without a manifest cannot request tools and the user is not prompted', q('[role=alertdialog]') === null && posted.at(-1).data.ok === false && /not declared/.test(posted.at(-1).data.error))
check('a page without a manifest shows no explanatory text', visibleText() === '')

// ---------------------------------------------------------------- problems are shown only when nothing can be shown
tabParams = { path: 'missing.html' }
readImpl = async () => ({ ok: false, error: { message: 'not found' } })
await render()
check('a failed read shows only the reason and no page', visibleText() === 'Could not read the file: not found' && q('iframe') === null && qa('button').length === 0)
tabParams = { path: 'big.html' }
readImpl = async () => ({ ok: true, value: { data: new Uint8Array(2 * 1024 * 1024 + 1) } })
await render()
check('an oversized file shows only the size message and no page', visibleText() === 'The file is too large (limit 2 MiB).' && q('iframe') === null)
tabParams = { path: 'thrown.html' }
readImpl = async () => { throw new Error('boom') }
await render()
check('a read that throws is reported the same way', visibleText() === 'Could not read the file: boom' && q('iframe') === null)
tabParams = {}
await render()
check('a tab without a path shows nothing at all', visibleText() === '' && q('iframe') === null && chromeChildren().length === 0)

// invalid manifest: silent for the user, fails closed, visible to developers in the console
const warnings = []
const realWarn = console.warn
console.warn = (...args) => { warnings.push(args.join(' ')) }
tabParams = { path: 'bad.html' }
readImpl = async () => fileBytes('<script type="application/artifact-manifest+json">{"tools":["bash"]}</script><p>x</p>')
await render()
console.warn = realWarn
captureFrame()
check('an invalid manifest is not shown to the user', visibleText() === '' && !container.textContent.includes('Manifest ignored'))
check('an invalid manifest is reported to the developer console', warnings.some((line) => line.includes('manifest ignored: invalid tool name: bash')), warnings.join(' | '))
await send({ __ab: true, id: 1, type: 'call', tool: 'mcp__artifacts__list', args: {} })
check('invalid manifest fails closed: no prompt, error reply', q('[role=alertdialog]') === null && posted.at(-1).data.ok === false)

// ---------------------------------------------------------------- folder previews
const folderPath = 'reports/dashboard'
const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(folderPath))).toString('hex')
const folderFiles = {
  'index.html': '<!doctype html><html><head><title>Report</title><link rel="stylesheet" href="css/main.css"><script defer src="js/main.js"></script></head><body><h1>Folder preview</h1><img src="assets/pixel.png"><img srcset="assets/pixel.png 1x, ./assets/pixel.png 2x"><img src="../outside.png"><script src="https://example.invalid/ext.js"></script></body></html>',
  'css/main.css': 'body {background:url(../assets/pixel.png)}',
  'js/main.js': 'window.example = true;',
  'assets/pixel.png': Buffer.from([0, 255]),
}
const folderPreview = JSON.stringify({ path: folderPath, files: Object.entries(folderFiles).map(([path, bytes]) => ({ path, data: Buffer.from(bytes).toString('base64') })) })
const folderReadAt = readCalls.length
tabParams = { path: folderPath }
readImpl = async (p) => p === '.grotta/previews/' + hash + '.json' ? fileBytes(folderPreview) : { ok: false, error: { message: 'unexpected path' } }
await render()
await flush()
const folderContent = await created.at(-1).blob.text()
check('folder tab only reads its bounded snapshot', readCalls.slice(folderReadAt).length === 1 && readCalls.at(-1).filePath === '.grotta/previews/' + hash + '.json')
check('folder tab remains opaque and uses a CSP before its assets', q('iframe')?.getAttribute('sandbox') === 'allow-scripts' && /connect-src 'none'/.test(folderContent) && folderContent.indexOf('Content-Security-Policy') < folderContent.indexOf('text/javascript'))
check('folder tab packs classic scripts, styles, images and srcset', folderContent.includes('Folder preview') && folderContent.includes('data:text/javascript') && folderContent.includes('data:text/css') && folderContent.includes('data:image/png;base64,AP8= 2x'))
const encodedCSS = /data:text\/css;charset=utf-8;base64,([A-Za-z0-9+/=]+)/.exec(folderContent)?.[1] || ''
check('CSS resolves its relative references from the stylesheet directory', Buffer.from(encodedCSS, 'base64').toString().includes('url("data:image/png;base64,AP8=")'))
check('external scripts and references outside the folder are not included', !folderContent.includes('example.invalid') && !folderContent.includes('outside.png'))
readImpl = async () => fileBytes(JSON.stringify({ path: folderPath, files: [{ path: '../outside.html', data: 'eA==' }] }))
await act(async () => { refreshHandler() }); await flush(); await flush()
check('malformed folder previews do not render an iframe', q('iframe') === null && /Invalid folder preview entry/.test(visibleText()))

// ---------------------------------------------------------------- unmount while a permission prompt is open
tabParams = { path: 'examples/bridge-demo.html' }
readImpl = async () => fileBytes(demoHtml)
await render()
captureFrame()
const postedBeforeUnmount = posted.length
await send({ __ab: true, id: 9, type: 'call', tool: 'mcp__artifacts__list', args: {} })
check('prompt open before unmount', q('[role=alertdialog]') !== null)
const relayCountBeforeUnmount = relayCalls.filter((c) => c.request).length
const unboundBefore = unbound
await act(async () => { root.unmount() })
await flush()
check('unmount while asking counts as a denial: nothing relayed, tab signal untouched', relayCalls.filter((c) => c.request).length === relayCountBeforeUnmount && tabAbort.signal.aborted === false)
check('unmount revokes the last blob URL', revoked.includes(created.at(-1).url))
check('unmount releases the refresh binding', unbound > unboundBefore)
check('no replies are attempted into a dead iframe beyond the denial', posted.length <= postedBeforeUnmount + 1)

// ---------------------------------------------------------------- transcript card for present_artifact
const cardSlot = registrations.slots.find((s) => s.def.name === 'tool.call.toolview')
check('card registered in tool.call.toolview keyed by the tool name with the locale', cardSlot && cardSlot.def.key === 'present_artifact' && cardSlot.def.locale === 'artifactBridge')
const cardInject = cardSlot.def.inject()
openCalls.length = 0
cardInject.openArtifact('reports/q3.html')
check('openArtifact opens an "artifact" tab with the path as a param', openCalls.length === 1 && openCalls[0].kind === 'artifact' && openCalls[0].options.params.path === 'reports/q3.html')
openThrows = true
let swallowed = true
try { cardInject.openArtifact('x.html') } catch { swallowed = false }
check('openArtifact swallows a failure when no session is on screen', swallowed)
openThrows = false

const cardContainer = window.document.createElement('div')
window.document.body.appendChild(cardContainer)
const cardRoot = createRoot(cardContainer)
const opens = []
const mountCard = async (cardProps) => {
  await act(async () => { cardRoot.render(React.createElement(cardSlot.component, { t: ctx.locale.bind('artifactBridge'), openArtifact: (p) => opens.push(p), ...cardProps })) })
}
const cardText = () => cardContainer.textContent
const cardButton = () => [...cardContainer.querySelectorAll('button')].find((b) => b.textContent === 'Open')
const resultBlock = (over = {}) => ({ kind: 'result', isError: false, content: [{ type: 'text', text: 'ok' }], call: { argsRaw: '{"path":"reports/q3.html","title":"Q3 report"}' }, ...over })

// A call watched live: preparing -> start -> result.
await mountCard({ phase: 'preparing', block: { phase: 'preparing' } })
check('card: preparing shows a status line and no button', cardText().includes('Preparing artifact…') && !cardButton())
await mountCard({ phase: 'start', block: { phase: 'start', argsRaw: '{"path":"reports/q3.html","title":"Q3 report"}' } })
check('card: running shows the title and path and no button yet', cardText().includes('Q3 report') && cardText().includes('Checking the file…') && !cardButton())
check('card: nothing opens before the host tool has accepted the file', opens.length === 0)
await mountCard({ phase: 'result', block: resultBlock() })
check('card: settled success shows the Open button', !!cardButton() && cardText().includes('Q3 report') && cardText().includes('reports/q3.html'))
check('card: a live call opens the tab by itself exactly once', opens.length === 1 && opens[0] === 'reports/q3.html')
await mountCard({ phase: 'result', block: resultBlock() })
check('card: re-rendering does not open it again', opens.length === 1)
await act(async () => { cardButton().dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
check('card: the Open button opens it on demand', opens.length === 2 && opens[1] === 'reports/q3.html')

// A card first mounted already settled is history and must not reopen tabs.
await act(async () => { cardRoot.unmount() })
const historyContainer = window.document.createElement('div')
window.document.body.appendChild(historyContainer)
const historyRoot = createRoot(historyContainer)
opens.length = 0
const reopened = []
await act(async () => { historyRoot.render(React.createElement(cardSlot.component, { t: ctx.locale.bind('artifactBridge'), openArtifact: (p) => opens.push(p), onArtifactReopened: (p) => reopened.push(p), phase: 'result', block: resultBlock() })) })
check('card: history (first mounted settled) never auto-opens', opens.length === 0)
const historyOpen = [...historyContainer.querySelectorAll('button')].find((b) => b.textContent === 'Open')
check('card: history still offers the Open button', Boolean(historyOpen))
await act(async () => { historyOpen.click() })
check('card: reopening old history opens it once and requests catalog indexing', opens.join() === 'reports/q3.html' && reopened.join() === 'reports/q3.html')
await act(async () => { historyRoot.unmount() })

// Failures.
const failContainer = window.document.createElement('div')
window.document.body.appendChild(failContainer)
const failRoot = createRoot(failContainer)
opens.length = 0
const failBlock = resultBlock({ isError: true, content: [{ type: 'text', text: 'The file must be inside the working directory' }] })
await act(async () => { failRoot.render(React.createElement(cardSlot.component, { t: ctx.locale.bind('artifactBridge'), openArtifact: (p) => opens.push(p), phase: 'start', block: { phase: 'start', argsRaw: '{"path":"../x.html"}' } })) })
await act(async () => { failRoot.render(React.createElement(cardSlot.component, { t: ctx.locale.bind('artifactBridge'), openArtifact: (p) => opens.push(p), phase: 'result', block: failBlock })) })
check('card: a failed call shows the reason, no Open button, and opens nothing', failContainer.textContent.includes('Could not present the artifact') && failContainer.textContent.includes('inside the working directory') && ![...failContainer.querySelectorAll('button')].length && opens.length === 0)

// Malformed arguments: no button, no open, no crash.
await act(async () => { failRoot.render(React.createElement(cardSlot.component, { t: ctx.locale.bind('artifactBridge'), openArtifact: (p) => opens.push(p), phase: 'result', block: resultBlock({ call: { argsRaw: '{"path":' } }) })) })
check('card: malformed arguments give no button and no open', ![...failContainer.querySelectorAll('button')].length && opens.length === 0)
await act(async () => { failRoot.unmount() })

console.log('\n' + passed + ' passed, ' + failed + ' failed')
window.close()
process.exit(failed === 0 ? 0 : 1)
