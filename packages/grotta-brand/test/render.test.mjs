// Integration test: loads the generated client.js with real React inside jsdom, applies the plugin to a strict
// fake context, and renders the brand components.
//   REACT_DIR=/some/dir node test/render.test.mjs      (dir must contain node_modules/{react,react-dom,jsdom})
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
globalThis.HTMLElement = window.HTMLElement
// React must load after the DOM globals exist (see the artifact-bridge tests for why).
const React = req('react')
const { createRoot } = req('react-dom/client')
const { act } = req('react')

let passed = 0
let failed = 0
function check(label, ok, detail) {
  if (ok) { passed += 1; console.log('PASS ' + label) } else { failed += 1; console.log('FAIL ' + label + (detail ? '  -> ' + detail : '')) }
}

let captured
window.__ModuleLoader__ = { load: (mod) => { captured = mod } }
new Function('window', source)(window)
check('module registers with the loader under its package id', captured && captured.id === '@origo/grotta-brand' && typeof captured.factory === 'function')
const plugin = captured.factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
check('module declares the two services it uses', plugin.inject.length === 2 && plugin.inject.includes('slots') && plugin.inject.includes('theme'))

// ---------------------------------------------------------------- strict fake context
const injectedOwners = []
const registered = []
const disposed = []
const overrides = []
const effects = []
const base = {
  effect: (fn, label) => { const dispose = fn(); effects.push({ label, dispose }); return dispose },
  slots: {
    inject: (owner, callback) => {
      injectedOwners.push(owner)
      const result = callback()
      if (result && typeof result.next === 'function') for (const item of result) registered.push(item)
      else if (result && result.def) registered.push(result)
      return () => { disposed.push(owner) }
    },
    register: (def, component) => ({ def, component }),
  },
  theme: {
    overrideTokens: (sourceId, tokens) => { overrides.push({ sourceId, tokens }); return () => { disposed.push('theme:' + sourceId) } },
  },
}
// Any service the module did not declare, or that this fake does not provide, throws on access.
const ctx = new Proxy(base, {
  get(target, prop) {
    if (prop in target) {
      if (['slots', 'theme'].includes(prop) && !plugin.inject.includes(prop)) throw new Error('cannot get property "' + String(prop) + '" without inject')
      return target[prop]
    }
    throw new Error('cannot get property "' + String(prop) + '" without inject')
  },
})
plugin.apply(ctx)

check('palette, sidebar, hero and shell styles are effect-owned', effects.length === 4 && effects.map((e) => e.label).join() === 'grotta-brand.palette,grotta-brand.sidebar,grotta-brand.hero,grotta-brand.chat')
check('the sidebar mark and name slots and the hero mark slot were claimed', ['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark'].every((o) => injectedOwners.includes(o)), injectedOwners.join())
check('three brand components and one shell style were registered, one per slot', registered.length === 4 && registered.map((r) => r.def.name).sort().join() === 'conversation.hero.brand.mark,shell.overlay,sidebar.brand.mark,sidebar.brand.name')
const chatStyle = registered.find((r) => r.def.id === 'grotta-brand.chat-style')?.component({})
check('chat style hides only the fin and rewords the two English labels', chatStyle?.type === 'style' && /\[data-chat-running\] \.tnXGgG_runningIcon\{display:none/.test(chatStyle.props.children) && chatStyle.props.children.includes('content:"Working…"') && chatStyle.props.children.includes('content:"Reasoning"'))
check('nothing else is claimed (no whale frame layer, no other slot)', !injectedOwners.some((o) => /hero\.frame|toolview|pane\.tab/.test(o)))
check('one palette layer, from this package, with the full token table', overrides.length === 1 && overrides[0].sourceId === '@origo/grotta-brand' && Object.keys(overrides[0].tokens).length === 54)
check('every token handed to the theme is a { light, dark } pair', Object.values(overrides[0].tokens).every((v) => typeof v.light === 'string' && typeof v.dark === 'string'))
check('the accent ramp reached the theme', overrides[0].tokens['--dsw-static-deepseek-500'].light === '#2a7a52')

// disposal removes the layer and the slot registrations
for (const { dispose } of effects) if (typeof dispose === 'function') dispose()
check('disposing the plugin removes the palette layer and releases the slots', disposed.includes('theme:@origo/grotta-brand') && disposed.includes('sidebar.brand.mark') && disposed.includes('conversation.hero.brand.mark'), disposed.join())

// ---------------------------------------------------------------- components
const byName = Object.fromEntries(registered.map((r) => [r.def.name, r.component]))
const Mark = byName['sidebar.brand.mark']
const Name = byName['sidebar.brand.name']
const Hero = byName['conversation.hero.brand.mark']
check('the hero slot uses the same mark component as the sidebar', Hero === Mark)

// pure inspection of the returned elements
const markEl = Mark({ size: 24 })
check('mark: square box at the requested size, hidden from assistive tech', markEl.props.style.width === 24 && markEl.props.style.height === 24 && markEl.props['aria-hidden'] === true && /\bgr-mark\b/.test(markEl.props.className))
const img = markEl.props.children.find((c) => c && c.type === 'img')
check('mark: embedded WebP, no alt text, not draggable', img.props.src.startsWith('data:image/webp;base64,') && img.props.alt === '' && img.props.draggable === false && img.props.width === 24)
const heroEl = Mark({ size: 34, className: 'host-fish' })
check('mark: keeps the host class and takes the host size', /\bgr-mark host-fish\b/.test(heroEl.props.className) && heroEl.props.style.width === 34 && heroEl.props.style.height === 34)
const nameEl = Name({})
check('name: exposed as an image labelled with the accented name', nameEl.props.role === 'img' && nameEl.props['aria-label'] === 'Gr\u00f3tta')
check('name: mask of the embedded PNG at the wordmark proportions', /^url\("data:image\/png;base64,/.test(nameEl.props.style.maskImage) && nameEl.props.style.maskImage === nameEl.props.style.WebkitMaskImage && nameEl.props.style.height === '16px' && nameEl.props.style.width === '58px', JSON.stringify({ w: nameEl.props.style.width, h: nameEl.props.style.height }))

// real render
const errors = []
const realError = console.error
console.error = (...args) => { errors.push(args.join(' ')) }
const container = window.document.getElementById('root')
const root = createRoot(container)
await act(async () => {
  root.render(React.createElement('div', null,
    React.createElement('div', { id: 'side' }, React.createElement(Mark, { size: 24 }), React.createElement(Name, {})),
    React.createElement('div', { id: 'hero' }, React.createElement(Hero, { size: 34, className: 'host-fish' })),
  ))
})
console.error = realError
const side = container.querySelector('#side')
check('render: the sidebar shows one mark image and one lettering element', side.querySelectorAll('img').length === 1 && side.querySelectorAll('.gr-name').length === 1)
check('render: the mark image carries its size', side.querySelector('img').getAttribute('width') === '24' && side.querySelector('.gr-mark').style.width === '24px')
check('render: the hero mark keeps the host class and its 34 px size', container.querySelector('#hero .gr-mark').className === 'gr-mark host-fish' && container.querySelector('#hero .gr-mark').style.width === '34px')
check('render: the lettering is labelled and sized', container.querySelector('.gr-name').getAttribute('aria-label') === 'Gr\u00f3tta' && container.querySelector('.gr-name').style.height === '16px')
check('render: the stylesheet is delivered with the component and has the dark-mode disc rule', /body\[data-ds-dark-theme\] \.gr-mark\{background:#e7f9ed/.test(container.querySelector('style').textContent))
check('render: no React errors or warnings', errors.length === 0, errors.join(' | ').slice(0, 300))
check('render: nothing is fetched from the network (no external URLs in the markup)', !/https?:/.test(container.innerHTML.replace(/xmlns="[^"]*"/g, '')))
await act(async () => { root.unmount() })

console.log('\n' + passed + ' passed, ' + failed + ' failed')
window.close()
process.exit(failed === 0 ? 0 : 1)
