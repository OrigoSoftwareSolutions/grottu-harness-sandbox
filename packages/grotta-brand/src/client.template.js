/**
 * grotta-brand - Client module (GENERATED into client.js by build/build_client.py; edit this template).
 *
 * Gives the harness the Grotta identity:
 *  - the swirl mark in the sidebar and on the home screen,
 *  - the lettering in the sidebar, drawn through a mask so it follows the theme's text colour,
 *  - the Grotta greens, applied as one token layer over the built-in light and dark themes.
 *
 * Everything between the `<core>` markers is pure and is tested headlessly by test/core.test.mjs.
 */
window.__ModuleLoader__.load({
  id: '@origo/grotta-brand',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // <core>
    const SOURCE = '@origo/grotta-brand'
    const NAME = 'Gr\u00f3tta'
    const MINT = '__MINT__'
    const MARK_URI = '__MARK_URI__'
    const WORDMARK_URI = '__WORDMARK_URI__'
    const WORDMARK_RATIO = __WORDMARK_RATIO__

    // Replacement colour ramps and the three navy-tinted aliases, as { light, dark } pairs (see build/make_assets.py).
    const TOKENS = __TOKENS__

    // Wordmark height in px; the width follows the artwork's own proportions.
    const NAME_HEIGHT = 16

    const CSS = [
      '.gr-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;box-sizing:border-box;line-height:0}',
      '.gr-mark img{display:block;width:100%;height:100%;object-fit:contain;pointer-events:none;user-select:none}',
      // The swirl is dark green: on the dark theme it sits on the logo\'s own mint disc so the blades stay legible.
      'body[data-ds-dark-theme] .gr-mark{background:' + MINT + ';border-radius:50%;corner-shape:round;padding:var(--gr-mark-inset,2px)}',
      '.gr-name{display:inline-block;flex:none;vertical-align:middle;background-color:currentColor;',
      '-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;',
      '-webkit-mask-size:contain;mask-size:contain}',
    ].join('')

    // The installed Chat renderer owns these labels (its locale registry rejects overlays).
    // Scope the visual substitutions to its current compiled classes; leave the timer, live
    // announcement and disclosure behavior alone, and fail open if the upstream markup changes.
    const CHAT_CSS = [
      '[data-chat-running] .tnXGgG_runningIcon{display:none !important}',
      ':lang(en) [data-chat-running] .tnXGgG_runningText{font-size:0 !important}',
      ':lang(en) [data-chat-running] .tnXGgG_runningText::after{content:"Working…";font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary);-webkit-text-fill-color:currentColor}',
      ':lang(en) [data-variant="think"].ijfCxa_root .ijfCxa_title{font-size:0 !important}',
      ':lang(en) [data-variant="think"].ijfCxa_root .ijfCxa_title::after{content:"Reasoning";font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary);-webkit-text-fill-color:currentColor}',
    ].join('\n')

    /** Check that an override table can be handed to the theme runtime: every value is a { light, dark } string pair. */
    function validateTokens(tokens) {
      const problems = []
      for (const [name, value] of Object.entries(tokens)) {
        if (!/^--dsw-(static|alias|specific)-[a-z0-9-]+$/.test(name)) problems.push('unexpected token name ' + name)
        if (value === null || typeof value !== 'object' || typeof value.light !== 'string' || typeof value.dark !== 'string') {
          problems.push('token ' + name + ' needs { light, dark }')
        } else if (value.light === '' || value.dark === '') {
          problems.push('token ' + name + ' has an empty value')
        }
      }
      return problems
    }

    /** Inline style of the lettering: the artwork is a mask, the colour comes from the surrounding text colour. */
    function nameStyle() {
      const mask = 'url("' + WORDMARK_URI + '")'
      return {
        width: Math.round(NAME_HEIGHT * WORDMARK_RATIO) + 'px',
        height: NAME_HEIGHT + 'px',
        WebkitMaskImage: mask,
        maskImage: mask,
      }
    }
    // </core>

    /** The swirl, square, at the size the slot asks for. The host class (if any) is kept for its surrounding geometry. */
    function GrottaMark(props) {
      const size = props.size
      const className = ['gr-mark', props.className].filter(Boolean).join(' ')
      return h('span', { className, style: { width: size, height: size, '--gr-mark-inset': typeof size === 'number' ? `${size * 0.09}px` : '2px' }, 'aria-hidden': true },
        h('style', null, CSS),
        h('img', { src: MARK_URI, alt: '', width: size, height: size, draggable: false }),
      )
    }

    /** The lettering. */
    function GrottaName() {
      return h('span', { className: 'gr-name', role: 'img', 'aria-label': NAME, style: nameStyle() },
        h('style', null, CSS),
      )
    }

    function ChatBrandStyle() {
      return h('style', { 'data-grotta-chat-brand': '' }, CHAT_CSS)
    }

    return {
      inject: ['slots', 'theme'],
      apply(ctx) {
        // One token layer over whichever built-in theme is active; removing the plugin removes the layer.
        ctx.effect(() => ctx.theme.overrideTokens(SOURCE, TOKENS), 'grotta-brand.palette')

        // The sidebar mark and name are single-occupant slots; the official brand plugin is switched off by this bundle's patch.
        ctx.effect(() => ctx.slots.inject('sidebar.brand.mark', () =>
          ctx.slots.inject('sidebar.brand.name', function* () {
            yield ctx.slots.register({ name: 'sidebar.brand.mark' }, GrottaMark)
            yield ctx.slots.register({ name: 'sidebar.brand.name' }, GrottaName)
          })), 'grotta-brand.sidebar')

        // The mark on the blank home screen.
        ctx.effect(() => ctx.slots.inject('conversation.hero.brand.mark', () =>
          ctx.slots.register({ name: 'conversation.hero.brand.mark' }, GrottaMark)), 'grotta-brand.hero')
        // Shell-owned so the override also applies when the sidebar is closed.
        ctx.effect(() => ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'grotta-brand.chat-style' }, ChatBrandStyle)), 'grotta-brand.chat')
      },
    }
  },
})
