// Pure checks of the generated client.js: the palette, the embedded artwork, the CSS and the style helpers.
// No dependencies:  node test/core.test.mjs
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const source = readFileSync(path.join(root, 'client.js'), 'utf8')
const m = /\/\/ <core>([\s\S]*?)\/\/ <\/core>/.exec(source)
if (!m) throw new Error('core markers not found in client.js')
const names = ['SOURCE', 'NAME', 'MINT', 'MARK_URI', 'WORDMARK_URI', 'WORDMARK_RATIO', 'TOKENS', 'NAME_HEIGHT', 'CSS', 'validateTokens', 'nameStyle']
const core = new Function(m[1] + '\nreturn { ' + names.join(', ') + ' }')()

let passed = 0
let failed = 0
function check(label, ok, detail) {
  if (ok) { passed += 1; console.log('PASS ' + label) } else { failed += 1; console.log('FAIL ' + label + (detail ? '  -> ' + detail : '')) }
}

const T = core.TOKENS
const names_ = Object.keys(T)

// ---------------------------------------------------------------- token table
check('every token is a { light, dark } string pair with a legal name', core.validateTokens(T).length === 0, core.validateTokens(T).join('; '))
check('validator rejects a bare string value', core.validateTokens({ '--dsw-static-x-1': '#fff' }).length === 1)
check('validator rejects a missing dark value', core.validateTokens({ '--dsw-static-x-1': { light: '#fff' } }).length === 1)
check('validator rejects an empty value', core.validateTokens({ '--dsw-static-x-1': { light: '', dark: '#000' } }).length === 1)
check('validator rejects a token name outside the theme namespace', core.validateTokens({ '--evil': { light: '#fff', dark: '#000' } }).length === 1)
const count = (prefix) => names_.filter((n) => n.startsWith(prefix)).length
check('neutral-bluish ramp is complete (22 steps)', count('--dsw-static-neutral-bluish-') === 22, String(count('--dsw-static-neutral-bluish-')))
check('neutral ramp is complete (16 steps)', count('--dsw-static-neutral-') - count('--dsw-static-neutral-bluish-') === 16)
check('accent ramp is complete (10 steps)', count('--dsw-static-deepseek-') === 10)
check('the three navy-tinted aliases are restated', ['--dsw-alias-interactive-bg-active', '--dsw-alias-interactive-bg-hover-accent', '--dsw-alias-interactive-bg-hover'].every((n) => n in T))
check('54 tokens in total: 48 ramp steps, 3 ink aliases, 3 interactive aliases', names_.length === 54, String(names_.length))
check('state colours are left alone (red, amber, green, violet, blue ramps untouched)', !names_.some((n) => /--dsw-static-(red|amber|green|violet|blue)-/.test(n)))
const isColour = (v) => /^#[0-9a-f]{6}$/.test(v) || /^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0?\.\d+\)$/.test(v)
check('every value is a plain hex or rgba colour', names_.every((n) => isColour(T[n].light) && isColour(T[n].dark)), names_.filter((n) => !isColour(T[n].light) || !isColour(T[n].dark)).join(', '))
check('static ramps are the same in both modes (the aliases pick the steps)', names_.filter((n) => n.startsWith('--dsw-static-')).every((n) => T[n].light === T[n].dark))
check('the interactive aliases differ by mode (green tint in light, white in dark)', T['--dsw-alias-interactive-bg-hover'].light !== T['--dsw-alias-interactive-bg-hover'].dark)

// ---------------------------------------------------------------- brand fidelity
check('mint is the logo background colour', core.MINT === '#e7f9ed')
check('the sidebar step is that mint', T['--dsw-static-neutral-bluish-50'].light === core.MINT)
check('the light-mode text ink is the wordmark green, set on the three text aliases', ['--dsw-alias-label-primary', '--dsw-alias-brand-primary', '--dsw-alias-brand-text'].every((n) => T[n].light === '#0f3926' && T[n].dark === core.MINT))
check('the dark canvas is a deep forest tone', T['--dsw-static-neutral-bluish-950'].dark === '#0c1b14')
check('the accent is green in light and dark steps', T['--dsw-static-deepseek-500'].light === '#2a7a52' && T['--dsw-static-deepseek-400'].light === '#52c08a')

// WCAG contrast from the real token values
function lum(hex) {
  const lin = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
const step = (name) => T['--dsw-static-' + name].light
const pairs = [
  ['text on canvas, light', T['--dsw-alias-label-primary'].light, step('neutral-bluish-00'), 7],
  ['secondary text on canvas, light', step('neutral-bluish-700'), step('neutral-bluish-00'), 4.5],
  ['text on sidebar, light', T['--dsw-alias-label-primary'].light, step('neutral-bluish-50'), 7],
  ['secondary text on sidebar, light', step('neutral-bluish-700'), step('neutral-bluish-50'), 4.5],
  ['text on canvas, dark', step('neutral-bluish-50'), step('neutral-bluish-950'), 7],
  ['secondary text on canvas, dark', step('neutral-bluish-300'), step('neutral-bluish-950'), 4.5],
  ['accent on canvas, light', step('deepseek-500'), step('neutral-bluish-00'), 4.5],
  ['accent on canvas, dark', step('deepseek-400'), step('neutral-bluish-950'), 4.5],
  ['button label on primary fill, light', step('neutral-bluish-00'), T['--dsw-alias-brand-primary'].light, 7],
  ['dark-mode text on a light button (step 1000 on step 50)', step('neutral-bluish-1000'), step('neutral-bluish-50'), 7],
]
for (const [label, fg, bg, want] of pairs) check('contrast ' + label + ' >= ' + want, ratio(fg, bg) >= want, ratio(fg, bg).toFixed(2))

// the ramps must still be ordered: lighter steps lighter, so the aliases keep their meaning
const ordered = (prefix, steps) => steps.every((s, i) => i === 0 || lum(T['--dsw-static-' + prefix + '-' + s].light) <= lum(T['--dsw-static-' + prefix + '-' + steps[i - 1]].light) + 1e-6)
check('neutral-bluish steps get darker from 00 to 1000', ordered('neutral-bluish', ['00', '50', '55', '60', '75', '90', '100', '150', '200', '300', '310', '400', '500', '600', '700', '750', '800', '850', '875', '900', '950', '1000']))
check('the darkest step is 1000, below the dark canvas 950', lum(step('neutral-bluish-1000')) <= lum(step('neutral-bluish-950')))
check('neutral steps get darker from 00 to 1000', ordered('neutral', ['00', '50', '100', '150', '200', '250', '300', '400', '500', '550', '600', '700', '800', '850', '900', '1000']))
check('accent steps get darker from 50 to 900', ordered('deepseek', ['50', '100', '200', '300', '400', '450', '500', '600', '800', '900']))

// ---------------------------------------------------------------- embedded artwork
const decode = (uri, mime) => { const p = 'data:' + mime + ';base64,'; return uri.startsWith(p) ? Buffer.from(uri.slice(p.length), 'base64') : null }
const mark = decode(core.MARK_URI, 'image/webp')
check('mark is a WebP data URI', mark && mark.subarray(0, 4).toString() === 'RIFF' && mark.subarray(8, 12).toString() === 'WEBP')
check('mark is small enough to embed (under 100 KB)', mark && mark.length < 100 * 1024, mark && String(mark.length))
const word = decode(core.WORDMARK_URI, 'image/png')
check('wordmark is a PNG data URI', word && word.subarray(1, 4).toString() === 'PNG')
const wh = word && [word.readUInt32BE(16), word.readUInt32BE(20)]
check('wordmark proportions match the ratio the code uses', wh && Math.abs(wh[0] / wh[1] - core.WORDMARK_RATIO) < 0.001, String(wh))
check('wordmark is small enough to embed (under 60 KB)', word && word.length < 60 * 1024)
check('the plugin icon exists and is a PNG under 256 KiB', existsSync(path.join(root, 'icon.png')) && readFileSync(path.join(root, 'icon.png')).length < 256 * 1024 && readFileSync(path.join(root, 'icon.png')).subarray(1, 4).toString() === 'PNG')

// ---------------------------------------------------------------- style helpers
check('name is spelled with its accent', core.NAME === 'Gr\u00f3tta' && core.NAME.normalize('NFC').length === 6)
const style = core.nameStyle()
check('lettering height is fixed and width follows the artwork', style.height === core.NAME_HEIGHT + 'px' && style.width === Math.round(core.NAME_HEIGHT * core.WORDMARK_RATIO) + 'px')
check('lettering is a mask of the wordmark (standard and webkit)', style.maskImage === style.WebkitMaskImage && style.maskImage.includes(core.WORDMARK_URI) && /^url\("data:image\/png;base64,/.test(style.maskImage))
check('lettering takes its colour from the text colour', /background-color:currentColor/.test(core.CSS))
check('dark theme puts the mark on the mint disc', new RegExp('body\\[data-ds-dark-theme\\] \\.gr-mark\\{background:' + core.MINT).test(core.CSS))
check('the round disc pairs border-radius 50% with corner-shape round', /border-radius:50%;corner-shape:round/.test(core.CSS))
check('the CSS loads nothing from the network', !/https?:/.test(core.CSS) && !/@import/.test(core.CSS))
check('the artwork loads nothing from the network', !/https?:/.test(core.MARK_URI + core.WORDMARK_URI))

// ---------------------------------------------------------------- generated file hygiene
check('client.js carries the generated-file banner', source.startsWith('// GENERATED by build/build_client.py'))
check('no template placeholder is left in client.js', !/__(MINT|MARK_URI|WORDMARK_URI|WORDMARK_RATIO|TOKENS)__/.test(source))
check('the module id matches the package name', /id: '@origo\/grotta-brand'/.test(source) && core.SOURCE === '@origo/grotta-brand')

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
