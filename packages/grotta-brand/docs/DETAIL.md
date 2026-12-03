# Grótta brand

Gives the harness the Grótta identity: the swirl mark, the lettering and a forest-and-mint palette.

## What changes

The swirl mark replaces the fish in the sidebar and on the blank home screen. The Grótta lettering
replaces the sidebar name. On the dark theme the mark sits on the logo's own mint disc so its blades
stay readable.

The colours come from the logo: mint (`#e7f9ed`) for the sidebar and rails, a very light mint for the
canvas, wordmark green (`#0f3926`) for text, and the mid greens for accents, focus rings and links.
The palette is applied as one layer over both the light and the dark theme, so the theme switch in
Settings keeps working. Success, error and warning colours are left alone.

In the English chat UI, the running label reads “Working…” and the thinking disclosure is labelled
“Reasoning”. The decorative DeepSeek fin is hidden. These visual overrides target the installed Chat
renderer; they do not change the disclosure’s behavior or the app’s underlying screen-reader copy.

## While it is installed

The official DeepSeek brand plugin is switched off, which also removes its animated whale on the home
screen. Removing this bundle brings the official brand back.

## What it does not change

The window title, the app icon in the dock or taskbar, and the browser tab icon are set when the
application is built, not by plugins, so they keep their current look.

## How it was made

`build/make_assets.py` cuts the mark and the lettering out of `source-art/grotta-logo.png` and computes
the palette in a perceptual colour space, keeping every step's lightness so contrast stays as designed.
It refuses to build if a text pair drops below the contrast targets. `build/build_client.py` embeds the
artwork into `client.js`. Edit `src/client.template.js`, not `client.js`.

## Checks

`test/core.test.mjs` (palette, ordering, contrast, artwork, 50 checks) and `test/render.test.mjs` (slot
wiring and the components in a DOM, 23 checks) passed during development. They do not show how it looks
in the running app, so the first look there is the real check.
