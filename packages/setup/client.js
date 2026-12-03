/**
 * @origo/setup - Client module: connection gate, then connection banner.
 *
 * Until every connection check has passed once on this machine, a full-window gate covers the
 * app (setup form, or the failing checks with "Check again"); there is no close or skip. After
 * that first pass the app is never blocked again: if a later check fails, a banner in the corner
 * says what failed and what to do, and the host tells the agent the same.
 *
 * The checks run on the host (at launch and on an interval); this module reads their result from
 * /origo-setup and shows it. It lives in `shell.overlay`, the frame-wide layer above every column.
 * No model is involved. The `<core>` section is pure and unit-tested.
 */
window.__ModuleLoader__.load({
  id: '@origo/setup',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    // <core>
    const FIELDS = [
      { key: 'url', label: 'Artifact service URL', placeholder: 'https://artifacts.example.is' },
      { key: 'tenantId', label: 'Tenant ID', placeholder: '00000000-0000-0000-0000-000000000000' },
      { key: 'clientId', label: 'Client ID (Grótta Artifacts Client)', placeholder: '00000000-0000-0000-0000-000000000000' },
      { key: 'apiClientId', label: 'API client ID (Grótta Artifacts API)', placeholder: '00000000-0000-0000-0000-000000000000' },
    ]

    /** Fill the form from a pasted tenant config: the whole file or just its "artifacts" block. */
    function parseTenantConfig(text) {
      let data
      try { data = JSON.parse(String(text)) } catch { return { error: 'That is not valid JSON.' } }
      const a = data && typeof data === 'object' && data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : data
      if (!a || typeof a !== 'object' || Array.isArray(a)) return { error: 'Expected a tenant config with an "artifacts" block.' }
      const out = {}
      for (const f of FIELDS) if (typeof a[f.key] === 'string') out[f.key] = a[f.key].trim()
      if (typeof a.people === 'boolean') out.people = a.people
      if (Object.keys(out).length === 0) return { error: 'No artifact connection details found in it.' }
      return { values: out }
    }

    /** The Grótta part of a form: endpoint, key (empty = keep the stored one) and model. */
    function grottaBody(form) {
      const g = { baseURL: String(form.grottaBaseUrl || '').trim() }
      const key = String(form.grottaKey || '').trim()
      const model = String(form.grottaModel || '').trim()
      if (key) g.apiKey = key
      if (model) g.model = model
      return g
    }

    function requestBody(form, scope) {
      const artifacts = { url: form.url.trim(), tenantId: form.tenantId.trim(), clientId: form.clientId.trim(), apiClientId: form.apiClientId.trim(), people: form.people === true }
      const body = { artifacts, grotta: grottaBody(form) }
      if (scope) body.scope = scope
      return body
    }

    /** Models to offer after a check: what Grótta advertised, with the current choice kept first. */
    function modelChoices(checks, current) {
      const g = (checks || []).find((c) => c.id === 'grotta')
      const offered = g && Array.isArray(g.models) ? g.models : []
      return current && !offered.includes(current) ? [current, ...offered] : offered
    }

    /** The non-secret part of the settings, as a tenant config others can paste. */
    function exportTenantConfig(artifacts) {
      const a = artifacts || {}
      return JSON.stringify({ artifacts: { url: a.url || '', tenantId: a.tenantId || '', clientId: a.clientId || '', apiClientId: a.apiClientId || '', people: a.people === true } }, null, 2)
    }

    /**
     * What to show for one monitor status.
     *   checking  first result not in yet, never validated: cover the app
     *   form      never validated and not configured: setup form, cannot be closed
     *   blocked   never validated, configured, something failing: failing checks, cannot be closed
     *   banner    validated before, something failing now: corner banner, app stays usable
     *   open      nothing to show
     */
    function gateMode(status) {
      if (!status || !status.health) return status && status.validatedOnce === true ? 'open' : 'checking'
      const health = status.health
      if (status.validatedOnce !== true) {
        if (health.configured !== true) return 'form'
        return health.allOk === true ? 'open' : 'blocked'
      }
      return health.allOk === true ? 'open' : 'banner'
    }

    const MARK = { ok: '✓', fail: '✕', pending: '…', skipped: '–' }
    function describeCheck(c) {
      if (c.state === 'ok') return 'HTTP 200'
      return c.detail || (c.status ? 'HTTP ' + c.status : c.state)
    }
    // </core>

    async function call(method, route, body) {
      const cfg = globalThis.__origoSetup
      const headers = { 'x-origo-setup-token': cfg.token }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const res = await fetch(cfg.base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' })
      let data = {}
      try { data = await res.json() } catch { /* empty */ }
      return { status: res.status, data }
    }

    const dark = () => { try { return window.matchMedia('(prefers-color-scheme: dark)').matches } catch { return false } }
    function palette() {
      return dark()
        ? { scrim: 'rgba(4,16,10,0.80)', card: '#10261b', text: '#e7f9ed', muted: '#9cc3ad', field: '#0b1c13', border: '#2b4a39', accent: '#6fd39a', accentText: '#062012', ok: '#6fd39a', fail: '#ff8a80', pending: '#f2c14e', warnBg: '#2a1d0a' }
        : { scrim: 'rgba(15,57,38,0.55)', card: '#ffffff', text: '#0f3926', muted: '#4c6b5b', field: '#f6fcf8', border: '#cfe6d8', accent: '#0f3926', accentText: '#e7f9ed', ok: '#1b7a45', fail: '#b3261e', pending: '#a26a00', warnBg: '#fff7e6' }
    }
    const FONT = 'system-ui, -apple-system, Segoe UI, sans-serif'

    // One status for the gate, the banner and the settings section: whoever learns something new
    // (a save, a re-check, a reset) publishes it and the others update at once.
    const statusListeners = new Set()
    const publishStatus = (status) => { if (status) for (const listener of statusListeners) listener(status) }

    function Gate() {
      const cfg = globalThis.__origoSetup
      const [status, setStatus] = useState(null)
      const [editing, setEditing] = useState(false) // settings form opened from the banner
      const [collapsed, setCollapsed] = useState(false)
      const [form, setForm] = useState({ url: '', tenantId: '', clientId: '', apiClientId: '', people: false, grottaBaseUrl: '', grottaKey: '', grottaModel: '' })
      const [hasKey, setHasKey] = useState(false)
      const [formResult, setFormResult] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [pasting, setPasting] = useState(false)
      const [pasteText, setPasteText] = useState('')
      const dialog = useRef(null)
      const c = palette()

      useEffect(() => { statusListeners.add(setStatus); return () => { statusListeners.delete(setStatus) } }, [])

      const mode = cfg ? gateMode(status) : 'open'
      const showForm = mode === 'form' || editing
      const blocking = mode === 'checking' || mode === 'form' || mode === 'blocked'

      async function loadForm() {
        try {
          const r = await call('GET', '/state')
          if (r.status === 200) {
            const d = r.data
            setForm((f) => ({
              ...f, ...(d.artifacts || {}),
              grottaBaseUrl: f.grottaBaseUrl || (d.grotta && d.grotta.baseURL) || (d.grottaDefaults && d.grottaDefaults.baseURL) || '',
              grottaModel: f.grottaModel || (d.defaultModel && d.grotta && d.defaultModel.provider === 'grotta' ? d.defaultModel.model : '') || (d.grottaDefaults && d.grottaDefaults.model) || '',
            }))
            setHasKey(r.data.hasKey === true)
          }
        } catch { /* the form still works empty */ }
      }

      async function poll() {
        try { const r = await call('GET', '/status'); if (r.status === 200) setStatus(r.data) } catch { /* next poll */ }
      }
      async function recheck() {
        setBusy(true); setError('')
        try { const r = await call('POST', '/recheck'); if (r.status === 200) publishStatus(r.data); else setError('HTTP ' + r.status) } catch { setError('Could not reach the harness.') }
        setBusy(false)
      }

      // Follow the host's monitor: fast until the first result is in, then at the configured pace.
      useEffect(() => {
        if (!cfg) return undefined
        let live = true
        let timer
        const tick = async () => {
          await poll()
          if (!live) return
          timer = setTimeout(tick, status && status.health ? (Number(cfg.pollMs) || 60000) : 1000)
        }
        void tick()
        return () => { live = false; clearTimeout(timer) }
      }, [status && status.health ? status.health.checkedAt : null])

      useEffect(() => { if (mode === 'form') void loadForm() }, [mode])
      useEffect(() => { if (mode !== 'banner') setCollapsed(false) }, [mode])

      // While a sign-in is pending, look again every few seconds until it completes.
      const pendingSignIn = (formResult && formResult.signIn) || (status && status.health && status.health.signIn)
      useEffect(() => {
        if (!pendingSignIn || busy) return undefined
        const timer = setTimeout(() => { void (showForm ? checkForm(true) : recheck()) }, 4000)
        return () => clearTimeout(timer)
      }, [pendingSignIn && pendingSignIn.userCode, busy, showForm, status && status.health && status.health.checkedAt, formResult])

      async function checkForm(quiet) {
        setBusy(true)
        if (!quiet) setError('')
        try {
          const r = await call('POST', '/check', requestBody(form, blocking ? 'all' : undefined))
          if (r.status === 200) setFormResult(r.data)
          else setError(r.data.error || 'HTTP ' + r.status)
        } catch { setError('Could not reach the harness.') }
        setBusy(false)
      }

      async function save() {
        setBusy(true); setError('')
        try {
          const r = await call('POST', '/save', requestBody(form, blocking ? 'all' : undefined))
          if (r.status === 200 && r.data.saved) {
            if (r.data.status) publishStatus(r.data.status)
            setFormResult(null); setEditing(false); setForm((f) => ({ ...f, grottaKey: '' }))
          } else {
            if (r.data.checks) setFormResult(r.data)
            setError(r.data.error || 'Not every connection returned HTTP 200 yet.')
          }
        } catch { setError('Could not reach the harness.') }
        setBusy(false)
      }

      // Blocking modes keep focus inside the gate.
      useEffect(() => {
        if (!blocking && !editing) return undefined
        const onFocus = (e) => {
          const d = dialog.current
          if (d && !d.contains(e.target)) { const first = d.querySelector('input,textarea,button:not([disabled])'); if (first) first.focus() }
        }
        document.addEventListener('focusin', onFocus, true)
        const first = dialog.current && dialog.current.querySelector('input,button:not([disabled])')
        if (first) first.focus()
        return () => document.removeEventListener('focusin', onFocus, true)
      }, [blocking, editing])

      if (mode === 'open' && !editing) return null

      const label = { display: 'block', fontSize: 12, fontWeight: 600, color: c.muted, margin: '12px 0 4px' }
      const input = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8, border: '1px solid ' + c.border, background: c.field, color: c.text, font: 'inherit', fontSize: 13 }
      const button = (primary, disabled) => ({
        padding: '8px 14px', borderRadius: 8, font: 'inherit', fontSize: 13, fontWeight: 600, cursor: disabled ? 'default' : 'pointer',
        border: primary ? 'none' : '1px solid ' + c.border, background: primary ? c.accent : 'transparent', color: primary ? c.accentText : c.text, opacity: disabled ? 0.5 : 1,
      })
      const errorLine = error && h('p', { role: 'alert', style: { color: c.fail, margin: '12px 0 0' } }, error)

      const checkList = (checks) => checks && checks.length > 0 && h('ul', { style: { listStyle: 'none', padding: 0, margin: '16px 0 0', borderTop: '1px solid ' + c.border } },
        checks.map((ch) => h('li', { key: ch.id, style: { display: 'flex', gap: 10, alignItems: 'baseline', padding: '7px 0', borderBottom: '1px solid ' + c.border } },
          h('span', { 'aria-hidden': 'true', style: { width: 14, fontWeight: 700, color: ch.state === 'ok' ? c.ok : ch.state === 'fail' ? c.fail : ch.state === 'pending' ? c.pending : c.muted } }, MARK[ch.state] || '?'),
          h('span', { style: { flex: 1 } }, ch.label),
          h('span', { style: { color: c.muted, fontVariantNumeric: 'tabular-nums' } }, describeCheck(ch)))))

      const signInBox = (signIn) => signIn && h('div', { style: { marginTop: 12, padding: 12, borderRadius: 10, background: c.field, border: '1px solid ' + c.border } },
        h('div', null, 'Sign in with your work account: open ',
          h('a', { href: signIn.verificationUri, target: '_blank', rel: 'noopener noreferrer', style: { color: c.text, fontWeight: 600 } }, signIn.verificationUri),
          ' and enter this code:'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 } },
          h('code', { style: { fontSize: 20, fontWeight: 700, letterSpacing: 2 } }, signIn.userCode),
          h('button', { type: 'button', style: button(false, false), onClick: () => { try { void navigator.clipboard.writeText(signIn.userCode) } catch { /* no clipboard */ } } }, 'Copy')),
        h('div', { style: { color: c.muted, marginTop: 6 } }, 'This checks again by itself every few seconds.'))

      const openSettings = () => {
        setError(''); setFormResult(null)
        if (mode === 'banner') { setEditing(true); return }
        void loadForm().then(() => setEditing(true))
      }

      // ---------------------------------------------------------------- banner (never blocks)
      if (mode === 'banner' && !editing) {
        const problems = status.problems || []
        const count = Math.max(problems.length, 1)
        const shell = { position: 'fixed', right: 16, bottom: 16, zIndex: 2147483000, pointerEvents: 'auto', fontFamily: FONT, fontSize: 13, color: c.text }
        if (collapsed) {
          return h('button', { type: 'button', onClick: () => setCollapsed(false), style: { ...shell, ...button(false, false), background: c.warnBg, borderColor: c.pending, boxShadow: '0 6px 20px rgba(0,0,0,0.18)' } },
            '⚠ ' + count + (count === 1 ? ' connection problem' : ' connection problems'))
        }
        return h('div', { role: 'status', 'aria-live': 'polite', style: { ...shell, width: 380, maxHeight: '70vh', overflowY: 'auto', background: c.card, border: '1px solid ' + c.pending, borderRadius: 12, padding: 16, boxShadow: '0 12px 36px rgba(0,0,0,0.25)', lineHeight: 1.45 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('strong', { style: { flex: 1, fontSize: 14 } }, '⚠ Connection problem'),
            h('button', { type: 'button', 'aria-label': 'Minimise', title: 'Minimise', style: { ...button(false, false), padding: '2px 8px' }, onClick: () => setCollapsed(true) }, '–')),
          problems.length === 0
            ? h('p', { style: { margin: '8px 0 0' } }, status.health.configured === false ? 'The connection settings are missing on this machine.' : 'A connection check failed.')
            : problems.map((p) => h('div', { key: p.id, style: { marginTop: 10 } },
              h('div', { style: { fontWeight: 600 } }, p.label),
              h('div', null, p.problem),
              h('div', { style: { color: c.muted } }, 'What to do: ' + p.user))),
          signInBox(status.health.signIn),
          errorLine,
          h('div', { style: { color: c.muted, fontSize: 12, marginTop: 10 } }, 'Checked ' + new Date(status.health.checkedAt).toLocaleTimeString() + '. The assistant has been told what is not working.'),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } },
            h('button', { type: 'button', style: button(false, busy), disabled: busy, onClick: openSettings }, 'Change settings'),
            h('button', { type: 'button', style: button(true, busy), disabled: busy, onClick: () => { void recheck() } }, busy ? 'Checking…' : 'Check again')))
      }

      if (editing && !blocking) {
        return h('div', {
          style: { position: 'fixed', inset: 0, zIndex: 2147483000, pointerEvents: 'auto', background: c.scrim, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 },
          onKeyDown: (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); setEditing(false) } },
          onMouseDown: (e) => { if (e.target === e.currentTarget) setEditing(false) },
        },
        h('div', { ref: dialog, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Grótta connection', style: { width: '100%', maxWidth: 640, maxHeight: '90vh', overflowY: 'auto', background: c.card, color: c.text, borderRadius: 14, padding: 24, boxShadow: '0 20px 60px rgba(0,0,0,0.35)' } },
          h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
            h('button', { type: 'button', style: button(false, false), onClick: () => setEditing(false) }, 'Close')),
          h(ConnectionSection, { close: () => setEditing(false), embedded: true })))
      }

      // ---------------------------------------------------------------- gate / settings dialog
      const onKeyDown = (e) => {
        e.stopPropagation()
        if (e.key === 'Escape') { e.preventDefault(); if (editing && !blocking) setEditing(false); return }
        if (e.key !== 'Tab' || !dialog.current) return
        const items = [...dialog.current.querySelectorAll('input,textarea,button:not([disabled]),a[href]')]
        if (items.length === 0) return
        const i = items.indexOf(document.activeElement)
        if (e.shiftKey && i <= 0) { e.preventDefault(); items[items.length - 1].focus() }
        else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus() }
      }
      const edit = (key) => (e) => {
        const value = key === 'people' ? e.target.checked : e.target.value
        setForm((f) => ({ ...f, [key]: value }))
        setFormResult(null)
      }
      const applyPaste = () => {
        const parsed = parseTenantConfig(pasteText)
        if (parsed.error) { setError(parsed.error); return }
        setForm((f) => ({ ...f, ...parsed.values }))
        setFormResult(null); setError(''); setPasting(false); setPasteText('')
      }

      let title, intro, body, actions
      if (!showForm && mode === 'checking') {
        title = 'Checking connections…'
        intro = 'Grótta, sign-in and artifact storage are being checked before the harness opens for the first time.'
      } else if (!showForm && mode === 'blocked') {
        title = 'Grótta is not available yet'
        intro = 'The harness opens once every connection below returns HTTP 200.'
        body = h(React.Fragment, null, checkList(status.health.checks), signInBox(status.health.signIn),
          (status.problems || []).map((p) => h('p', { key: p.id, style: { margin: '10px 0 0' } }, h('strong', null, p.label + ': '), p.user)),
          errorLine)
        actions = [
          h('button', { key: 'edit', type: 'button', style: button(false, busy), disabled: busy, onClick: openSettings }, 'Change settings'),
          h('button', { key: 'again', type: 'button', style: button(true, busy), disabled: busy, onClick: () => { void recheck() } }, busy ? 'Checking…' : 'Check again'),
        ]
      } else {
        const canSave = Boolean(formResult && formResult.allOk) && !busy
        title = 'Connect Grótta'
        intro = blocking
          ? 'Fill in your organisation\'s connection details and your Grótta API key. You can continue once every check returns HTTP 200.'
          : 'Change the connection details or the Grótta API key. Nothing is saved unless every check returns HTTP 200.'
        body = h(React.Fragment, null,
          h('div', { style: { marginTop: 12 } },
            pasting
              ? h('div', null,
                h('label', { style: label, htmlFor: 'origo-paste' }, 'Paste the tenant config from your administrator'),
                h('textarea', { id: 'origo-paste', style: { ...input, minHeight: 110, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 }, value: pasteText, onChange: (e) => setPasteText(e.target.value) }),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                  h('button', { type: 'button', style: button(false, !pasteText), disabled: !pasteText, onClick: applyPaste }, 'Fill in'),
                  h('button', { type: 'button', style: button(false, false), onClick: () => { setPasting(false); setPasteText('') } }, 'Cancel')))
              : h('button', { type: 'button', style: button(false, false), onClick: () => setPasting(true) }, 'Paste tenant config…')),
          FIELDS.map((f) => h('div', { key: f.key },
            h('label', { style: label, htmlFor: 'origo-' + f.key }, f.label),
            h('input', { id: 'origo-' + f.key, style: input, value: form[f.key], placeholder: f.placeholder, onChange: edit(f.key), spellCheck: false, autoComplete: 'off' }))),
          h('label', { style: { ...label, display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 } },
            h('input', { type: 'checkbox', checked: form.people === true, onChange: edit('people') }),
            'People picker (needs Microsoft Graph consent in your tenant)'),
          h('h3', { style: { margin: '18px 0 0', fontSize: 14 } }, 'Grótta model'),
          h('p', { style: { margin: '2px 0 0', color: c.muted } }, 'Saved as the "Grótta" model provider and made the default model. Change it later under Settings → Models.'),
          h('label', { style: label, htmlFor: 'origo-grottaBaseUrl' }, 'Grótta endpoint'),
          h('input', { id: 'origo-grottaBaseUrl', style: input, value: form.grottaBaseUrl, onChange: edit('grottaBaseUrl'), spellCheck: false, autoComplete: 'off', placeholder: 'https://grotta.example.is/api/v1/' }),
          h('label', { style: label, htmlFor: 'origo-grottaKey' }, 'Grótta API key'),
          h('input', { id: 'origo-grottaKey', type: 'password', style: input, value: form.grottaKey, onChange: edit('grottaKey'), autoComplete: 'off', placeholder: hasKey ? 'A key is already stored; leave empty to keep it' : '' }),
          h('label', { style: label, htmlFor: 'origo-grottaModel' }, 'Model'),
          (() => {
            const choices = modelChoices(formResult && formResult.checks, form.grottaModel)
            return choices.length > 1
              ? h('select', { id: 'origo-grottaModel', style: input, value: form.grottaModel, onChange: edit('grottaModel') }, choices.map((m) => h('option', { key: m, value: m }, m)))
              : h('input', { id: 'origo-grottaModel', style: input, value: form.grottaModel, onChange: edit('grottaModel'), spellCheck: false, autoComplete: 'off', placeholder: 'Check connections to list the models Grótta offers' })
          })(),
          formResult && checkList(formResult.checks), formResult && signInBox(formResult.signIn), errorLine)
        actions = [
          !blocking && h('button', { key: 'cancel', type: 'button', style: button(false, busy), disabled: busy, onClick: () => { setEditing(false); setError(''); setFormResult(null) } }, 'Cancel'),
          h('button', { key: 'check', type: 'button', style: button(false, busy), disabled: busy, onClick: () => { void checkForm(false) } }, busy ? 'Checking…' : 'Check connections'),
          h('button', { key: 'save', type: 'button', style: button(true, !canSave), disabled: !canSave, onClick: () => { void save() } }, 'Save and continue'),
        ].filter(Boolean)
      }

      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 2147483000, pointerEvents: 'auto', background: c.scrim, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, backdropFilter: 'blur(4px)' },
        onKeyDown, onMouseDown: (e) => { if (e.target === e.currentTarget) e.preventDefault() },
        onContextMenu: (e) => { e.preventDefault(); e.stopPropagation() },
      },
      h('div', {
        ref: dialog, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'origo-setup-title', tabIndex: -1,
        style: { width: '100%', maxWidth: 560, maxHeight: '90vh', overflowY: 'auto', background: c.card, color: c.text, borderRadius: 14, padding: 24, boxShadow: '0 20px 60px rgba(0,0,0,0.35)', fontFamily: FONT, fontSize: 13, lineHeight: 1.45, outline: 'none' },
      },
      h('h2', { id: 'origo-setup-title', style: { margin: 0, fontSize: 18 } }, title),
      h('p', { style: { margin: '6px 0 0', color: c.muted } }, intro),
      body,
      actions && h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 } }, actions)))
    }


    // ---------------------------------------------------------------- settings section
    // "Grótta connection" in the harness's Settings panel (and behind the banner's "Change
    // settings"). Every part can be changed on its own, at any time:
    //   status            the latest result of every check, "Check now"
    //   work account      who is signed in, sign in, sign out
    //   Grótta model      the provider's endpoint, models and key state; changed on the Models page
    //   artifact service  URL and Entra IDs, paste or copy as a tenant config, check, save
    //   reset             back to first run on this machine (the gate blocks again)
    function ConnectionSection(props) {
      const cfg = globalThis.__origoSetup
      const c = palette()
      const [status, setStatus] = useState(null)
      const [account, setAccount] = useState(null)
      const [signIn, setSignIn] = useState(null)
      const [hasKey, setHasKey] = useState(false)
      const [grotta, setGrotta] = useState(null)
      const [grottaState, setGrottaState] = useState({ isDefault: false, defaultModel: null })
      const [gForm, setGForm] = useState({ grottaBaseUrl: '', grottaKey: '', grottaModel: '' })
      const [gResult, setGResult] = useState(null)
      const [conn, setConn] = useState({ url: '', tenantId: '', clientId: '', apiClientId: '', people: false })
      const [connResult, setConnResult] = useState(null)
      const [pasting, setPasting] = useState(false)
      const [pasteText, setPasteText] = useState('')
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState({})
      const [confirming, setConfirming] = useState('')

      const note = (part, text, bad) => setMessage((m) => ({ ...m, [part]: text ? { text, bad: Boolean(bad) } : undefined }))
      const take = (st) => { if (st && st.health !== undefined) { setStatus(st); publishStatus(st) } }

      async function loadAll() {
        try {
          const [st, ac, sv] = await Promise.all([call('GET', '/status'), call('GET', '/account'), call('GET', '/state')])
          if (st.status === 200) setStatus(st.data)
          if (ac.status === 200) setAccount(ac.data)
          if (sv.status === 200) {
            setHasKey(sv.data.hasKey === true)
            setGrotta(sv.data.grotta || null)
            setGrottaState({ isDefault: sv.data.grottaIsDefault === true, defaultModel: sv.data.defaultModel || null })
            if (!sv.data.grotta && sv.data.grottaDefaults) setGForm((g) => ({ ...g, grottaBaseUrl: g.grottaBaseUrl || sv.data.grottaDefaults.baseURL || '', grottaModel: g.grottaModel || sv.data.grottaDefaults.model || '' }))
            if (sv.data.artifacts) setConn({ url: '', tenantId: '', clientId: '', apiClientId: '', people: false, ...sv.data.artifacts })
          }
        } catch { note('status', 'Could not reach the harness.', true) }
      }
      useEffect(() => { if (cfg) void loadAll() }, [])
      useEffect(() => { statusListeners.add(setStatus); return () => { statusListeners.delete(setStatus) } }, [])

      async function run(part, fn) {
        setBusy(part); note(part, '')
        try { await fn() } catch (e) { note(part, 'Could not reach the harness (' + (e && e.message || 'no answer') + ').', true) }
        setBusy('')
      }

      // Work account: keep asking while a sign-in code is shown, until it completes.
      useEffect(() => {
        if (!signIn) return undefined
        const timer = setTimeout(() => { void doSignIn(true) }, 4000)
        return () => clearTimeout(timer)
      }, [signIn])
      async function doSignIn(quiet) {
        const r = await call('POST', '/signin')
        if (r.status !== 200) { if (!quiet) note('account', r.data.error || 'HTTP ' + r.status, true); return }
        if (r.data.signedIn) { setSignIn(null); setAccount({ configured: true, signedIn: true, identity: r.data.identity }); note('account', 'Signed in.'); return }
        if (r.data.configured === false) { note('account', 'Save the artifact connection first.', true); return }
        setSignIn(r.data.signIn || null)
        if (r.data.error) note('account', 'Sign-in ' + r.data.error + '. A new code is shown.', true)
      }

      if (!cfg) return h('p', null, 'The Grótta connection can only be changed on the computer that runs the harness.')

      const box = { border: '1px solid ' + c.border, borderRadius: 12, padding: 16, marginTop: 14 }
      const head = { margin: 0, fontSize: 15 }
      const muted = { color: c.muted, margin: '4px 0 0' }
      const label = { display: 'block', fontSize: 12, fontWeight: 600, color: c.muted, margin: '10px 0 4px' }
      const input = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8, border: '1px solid ' + c.border, background: c.field, color: c.text, font: 'inherit', fontSize: 13 }
      const button = (primary, disabled, danger) => ({
        padding: '7px 13px', borderRadius: 8, font: 'inherit', fontSize: 13, fontWeight: 600, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
        border: primary ? 'none' : '1px solid ' + (danger ? c.fail : c.border), background: primary ? (danger ? c.fail : c.accent) : 'transparent',
        color: primary ? (danger ? '#fff' : c.accentText) : (danger ? c.fail : c.text),
      })
      const row = { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12, alignItems: 'center' }
      const msg = (part) => message[part] && h('p', { role: message[part].bad ? 'alert' : 'status', style: { margin: '10px 0 0', color: message[part].bad ? c.fail : c.ok } }, message[part].text)
      const checks = (list) => list && list.length > 0 && h('ul', { style: { listStyle: 'none', padding: 0, margin: '10px 0 0' } },
        list.map((ch) => h('li', { key: ch.id, style: { display: 'flex', gap: 10, alignItems: 'baseline', padding: '5px 0', borderTop: '1px solid ' + c.border } },
          h('span', { 'aria-hidden': 'true', style: { width: 14, fontWeight: 700, color: ch.state === 'ok' ? c.ok : ch.state === 'fail' ? c.fail : ch.state === 'pending' ? c.pending : c.muted } }, MARK[ch.state] || '?'),
          h('span', { style: { flex: 1 } }, ch.label),
          h('span', { style: { color: c.muted } }, describeCheck(ch)))))
      const codeBox = (s) => s && h('div', { style: { marginTop: 10, padding: 12, borderRadius: 10, background: c.field, border: '1px solid ' + c.border } },
        h('div', null, 'Open ', h('a', { href: s.verificationUri, target: '_blank', rel: 'noopener noreferrer', style: { color: c.text, fontWeight: 600 } }, s.verificationUri), ' and enter:'),
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 6 } },
          h('code', { style: { fontSize: 18, fontWeight: 700, letterSpacing: 2 } }, s.userCode),
          h('button', { type: 'button', style: button(false, false), onClick: () => { try { void navigator.clipboard.writeText(s.userCode) } catch { /* no clipboard */ } } }, 'Copy')))
      // Two-step confirmation for anything that removes something.
      const confirmButton = (id, text, confirmText, action) => confirming === id
        ? h(React.Fragment, { key: id },
          h('button', { type: 'button', style: button(true, Boolean(busy), true), disabled: Boolean(busy), onClick: () => { setConfirming(''); void action() } }, confirmText),
          h('button', { type: 'button', style: button(false, false), onClick: () => setConfirming('') }, 'Cancel'))
        : h('button', { key: id, type: 'button', style: button(false, Boolean(busy), true), disabled: Boolean(busy), onClick: () => setConfirming(id) }, text)

      const health = status && status.health
      const problems = (status && status.problems) || []
      const editConn = (k) => (e) => { const v = k === 'people' ? e.target.checked : e.target.value; setConn((x) => ({ ...x, [k]: v })); setConnResult(null) }
      const connBody = () => ({ artifacts: { url: conn.url.trim(), tenantId: conn.tenantId.trim(), clientId: conn.clientId.trim(), apiClientId: conn.apiClientId.trim(), people: conn.people === true } })

      return h('div', { style: { fontFamily: FONT, fontSize: 13, lineHeight: 1.45, color: props.embedded ? c.text : 'inherit' } },
        h('h2', { style: { margin: 0, fontSize: 18 } }, 'Grótta connection'),
        h('p', { style: muted }, 'Each part is checked on its own and saved only when its checks return HTTP 200. Nothing here asks for an Azure or storage secret.'),

        // ---- status
        h('section', { style: box },
          h('h3', { style: head }, 'Status'),
          h('p', { style: muted }, !health ? 'Not checked yet.'
            : (health.configured === false ? 'Not configured on this machine.' : health.allOk ? '✓ Every connection returns HTTP 200.' : '⚠ ' + problems.length + (problems.length === 1 ? ' connection is failing.' : ' connections are failing.'))
              + (health && health.checkedAt ? ' Checked ' + new Date(health.checkedAt).toLocaleTimeString() + '.' : '')),
          health && checks(health.checks),
          problems.map((p) => h('p', { key: p.id, style: { margin: '8px 0 0' } }, h('strong', null, p.label + ': '), p.problem + ' ', h('span', { style: { color: c.muted } }, p.user))),
          h('div', { style: row },
            h('button', { type: 'button', style: button(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('status', async () => { const r = await call('POST', '/recheck'); take(r.data) }) }, busy === 'status' ? 'Checking…' : 'Check now')),
          msg('status')),

        // ---- work account
        h('section', { style: box },
          h('h3', { style: head }, 'Work account'),
          h('p', { style: muted }, !account || !account.configured ? 'Save the artifact connection first.'
            : account.signedIn ? 'Signed in as ' + ((account.identity && (account.identity.name || account.identity.upn)) || 'your work account') + (account.identity && account.identity.upn && account.identity.name ? ' (' + account.identity.upn + ')' : '') + '.'
              : 'Not signed in. Publishing and sharing artifacts needs a sign-in.'),
          codeBox(signIn),
          h('div', { style: row },
            account && account.configured && !account.signedIn && h('button', { type: 'button', style: button(true, Boolean(busy)), disabled: Boolean(busy) || Boolean(signIn), onClick: () => run('account', () => doSignIn(false)) }, signIn ? 'Waiting for sign-in…' : 'Sign in'),
            account && account.signedIn && confirmButton('signout', 'Sign out', 'Sign out now', () => run('account', async () => {
              const r = await call('POST', '/signout'); take(r.data); setAccount({ configured: true, signedIn: false, identity: null }); note('account', 'Signed out.')
            }))),
          msg('account')),

        // ---- Grótta model provider (an item on the Models page; checked here)
        h('section', { style: box },
          h('h3', { style: head }, 'Grótta model'),
          !grotta
            ? h(React.Fragment, null,
              h('p', { style: muted }, 'There is no Grótta model provider on this computer. Set it up here: it is created on the Models page as "Grótta" and made the default model.'),
              h('label', { style: label, htmlFor: 'origo-s-gurl' }, 'Grótta endpoint'),
              h('input', { id: 'origo-s-gurl', style: input, value: gForm.grottaBaseUrl, spellCheck: false, autoComplete: 'off', onChange: (e) => { setGForm((g) => ({ ...g, grottaBaseUrl: e.target.value })); setGResult(null) } }),
              h('label', { style: label, htmlFor: 'origo-s-gkey' }, 'Grótta API key'),
              h('input', { id: 'origo-s-gkey', type: 'password', style: input, value: gForm.grottaKey, autoComplete: 'off', onChange: (e) => { setGForm((g) => ({ ...g, grottaKey: e.target.value })); setGResult(null) } }),
              h('label', { style: label, htmlFor: 'origo-s-gmodel' }, 'Model'),
              (() => {
                const choices = modelChoices(gResult && gResult.checks, gForm.grottaModel)
                return choices.length > 1
                  ? h('select', { id: 'origo-s-gmodel', style: input, value: gForm.grottaModel, onChange: (e) => setGForm((g) => ({ ...g, grottaModel: e.target.value })) }, choices.map((m) => h('option', { key: m, value: m }, m)))
                  : h('input', { id: 'origo-s-gmodel', style: input, value: gForm.grottaModel, spellCheck: false, autoComplete: 'off', onChange: (e) => setGForm((g) => ({ ...g, grottaModel: e.target.value })) })
              })(),
              gResult && checks(gResult.checks),
              h('div', { style: row },
                h('button', { type: 'button', style: button(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('grotta', async () => {
                  const r = await call('POST', '/check', { grotta: grottaBody(gForm) })
                  if (r.status === 200) { setGResult(r.data); note('grotta', r.data.allOk ? 'Grótta answers with HTTP 200.' : 'Grótta does not accept these details yet.', !r.data.allOk) } else note('grotta', r.data.error || 'HTTP ' + r.status, true)
                }) }, busy === 'grotta' ? 'Checking…' : 'Check'),
                h('button', { type: 'button', style: button(true, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('grotta', async () => {
                  const r = await call('POST', '/save', { grotta: grottaBody(gForm) })
                  if (r.status === 200 && r.data.saved) { setGResult(null); setGForm((g) => ({ ...g, grottaKey: '' })); take(r.data.status); note('grotta', 'Grótta is set up and is the default model.'); await loadAll() }
                  else { if (r.data.checks) setGResult(r.data); note('grotta', r.data.error || 'Not saved: Grótta must answer with HTTP 200 first.', true) }
                }) }, 'Create Grótta model and make it default')))
            : h(React.Fragment, null,
              h('p', { style: muted }, 'Grótta is one of the harness\'s model providers. Its API key, endpoint and models are changed under Settings → Models → ' + (grotta.displayName || 'Grótta') + ', like any other model.'),
              h('dl', { style: { display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', margin: '10px 0 0' } },
                h('dt', { style: { color: c.muted } }, 'Endpoint'), h('dd', { style: { margin: 0, wordBreak: 'break-all' } }, grotta.baseURL || '(none set)'),
                h('dt', { style: { color: c.muted } }, 'Models'), h('dd', { style: { margin: 0 } }, grotta.models && grotta.models.length ? grotta.models.join(', ') : '(none listed)'),
                h('dt', { style: { color: c.muted } }, 'API key'), h('dd', { style: { margin: 0 } }, hasKey ? 'stored (never shown)' : 'not stored'),
                h('dt', { style: { color: c.muted } }, 'Default model'), h('dd', { style: { margin: 0 } }, grottaState.defaultModel ? grottaState.defaultModel.provider + ' / ' + grottaState.defaultModel.model + (grottaState.isDefault ? '' : '  (not Grótta)') : '(none)'))),
          grotta && health && health.checks && checks(health.checks.filter((ch) => ch.id === 'grotta')),
          grotta && h('div', { style: row },
            h('button', { type: 'button', style: button(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('grotta', async () => {
              const r = await call('POST', '/recheck'); take(r.data); await loadAll()
            }) }, busy === 'grotta' ? 'Checking…' : 'Test Grótta now'),
            !grottaState.isDefault && h('button', { type: 'button', style: button(true, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('grotta', async () => {
              const r = await call('POST', '/make-default'); if (r.status === 200) { note('grotta', 'Grótta is now the default model.'); await loadAll() } else note('grotta', r.data.error || 'HTTP ' + r.status, true)
            }) }, 'Make Grótta the default model')),
          msg('grotta')),

        // ---- artifact connection
        h('section', { style: box },
          h('h3', { style: head }, 'Artifact service'),
          h('p', { style: muted }, 'Your organisation\'s artifact service and Entra app registrations. Your administrator has these values.'),
          pasting
            ? h('div', null,
              h('label', { style: label, htmlFor: 'origo-section-paste' }, 'Paste a tenant config'),
              h('textarea', { id: 'origo-section-paste', style: { ...input, minHeight: 100, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 }, value: pasteText, onChange: (e) => setPasteText(e.target.value) }),
              h('div', { style: row },
                h('button', { type: 'button', style: button(false, !pasteText), disabled: !pasteText, onClick: () => {
                  const parsed = parseTenantConfig(pasteText)
                  if (parsed.error) { note('conn', parsed.error, true); return }
                  setConn((x) => ({ ...x, ...parsed.values })); setConnResult(null); setPasting(false); setPasteText(''); note('conn', 'Filled in. Check and save to use it.')
                } }, 'Fill in'),
                h('button', { type: 'button', style: button(false, false), onClick: () => { setPasting(false); setPasteText('') } }, 'Cancel')))
            : h('div', { style: row },
              h('button', { type: 'button', style: button(false, false), onClick: () => setPasting(true) }, 'Paste tenant config…'),
              h('button', { type: 'button', style: button(false, false), onClick: () => { try { void navigator.clipboard.writeText(exportTenantConfig(conn)); note('conn', 'Copied. It holds no secrets and can be shared with colleagues.') } catch { note('conn', 'Could not copy.', true) } } }, 'Copy as tenant config')),
          FIELDS.map((f) => h('div', { key: f.key },
            h('label', { style: label, htmlFor: 'origo-section-' + f.key }, f.label),
            h('input', { id: 'origo-section-' + f.key, style: input, value: conn[f.key], placeholder: f.placeholder, spellCheck: false, autoComplete: 'off', onChange: editConn(f.key) }))),
          h('label', { style: { ...label, display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 } },
            h('input', { type: 'checkbox', checked: conn.people === true, onChange: editConn('people') }),
            'People picker (needs Microsoft Graph consent in your tenant)'),
          connResult && checks(connResult.checks),
          connResult && codeBox(connResult.signIn),
          h('div', { style: row },
            h('button', { type: 'button', style: button(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('conn', async () => {
              const r = await call('POST', '/check', connBody())
              if (r.status === 200) { setConnResult(r.data); note('conn', r.data.allOk ? 'Every artifact check returns HTTP 200.' : r.data.signIn ? 'Sign in with the code below, then check again.' : 'Not every artifact check passes yet.', !r.data.allOk && !r.data.signIn) }
              else note('conn', r.data.error || 'HTTP ' + r.status, true)
            }) }, busy === 'conn' ? 'Checking…' : 'Check'),
            h('button', { type: 'button', style: button(true, Boolean(busy)), disabled: Boolean(busy), onClick: () => run('conn', async () => {
              const r = await call('POST', '/save', connBody())
              if (r.status === 200 && r.data.saved) { setConnResult(null); take(r.data.status); note('conn', 'Saved.'); const ac = await call('GET', '/account'); if (ac.status === 200) setAccount(ac.data) }
              else if (r.status === 400) note('conn', r.data.error, true)
              else { setConnResult(r.data); note('conn', r.data.signIn ? 'Not saved yet: sign in with the code below, then save again.' : 'Not saved: every artifact check must return HTTP 200.', true) }
            }) }, busy === 'conn' ? 'Working…' : 'Check and save')),
          msg('conn')),

        // ---- reset
        h('section', { style: { ...box, borderColor: c.fail } },
          h('h3', { style: head }, 'Reset this computer'),
          h('p', { style: muted }, 'Removes the artifact connection settings, the stored Grótta API key and the work-account sign-in from this computer. The harness then asks for everything again before it can be used, as on first start. Use this when the computer changes hands or the organisation changes.'),
          h('div', { style: row },
            confirmButton('reset', 'Reset Grótta connection…', 'Yes, reset this computer', () => run('reset', async () => {
              const r = await call('POST', '/reset'); take(r.data); if (props.close) props.close()
            }))),
          msg('reset')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'origo-connection-gate', order: 10000, label: 'Grótta connection gate' },
          Gate,
        )), 'origo-setup.gate')
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'origo-connection', order: 5, label: 'Grótta connection' },
          ConnectionSection,
        )), 'origo-setup.settings')
      },
    }
  },
})
