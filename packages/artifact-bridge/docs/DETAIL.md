# Artifact bridge (prototype)

Render an HTML artifact inside a right-sidebar tab and let it ask for MCP tool calls, with a consent
card for every new request. This is a v0.1 prototype that proves the bridge idea; it is not a
finished product.

## What you see

The Artifact tab shows the page and its access controls, plus a permission prompt when the page asks
for a tool. Refresh reloads local files (including folder assets); for an already shared copy, use
**Get latest** to fetch a new version.

## Let the agent present an artifact

The agent has a `present_artifact` tool. Ask it to build a self-contained HTML page in your working
directory and show it to you. When the call finishes, a card appears in the conversation and the
Artifact tab opens by itself; the card's **Open** button reopens it later. Cards for old calls in a
reloaded conversation do not reopen tabs on their own.

The tool accepts a self-contained `.html` or `.htm` file, or a folder with a non-empty `index.html` at
its root. Keep it inside the working directory. A folder can contain up to 128 regular files totaling
2 MiB; dotfiles are skipped and symlinks and duplicate or ambiguous paths are refused. Present the
folder itself, not its entry file, to include its assets.

A folder can use relative stylesheet and classic script tags, images (including `srcset`), fonts and
media; CSS can reference relative assets with `url(...)`. Scripts that use modules or fetch files,
CSS `@import`, and navigation to other HTML files are not supported. The renderer packages supported
assets into the local sandboxed page; it does not serve a folder or expose workspace files to scripts.

## What protects you

- The artifact runs in an iframe with `sandbox="allow-scripts"` only. It cannot reach the app, cookies,
  storage, popups, forms, or the top page.
- A Content-Security-Policy is injected first: `connect-src 'none'`, no frames, no external resources.
  Remote scripts, fonts and images will not load, and `eval` is blocked. Self-contained files work.
- The artifact's only way out is `window.artifactBridge`:
  - `ping()` returns host info.
  - `call(tool, args)` asks for one MCP tool call.
- Only messages from the artifact's own iframe window are accepted.
- Each request goes through the same checks, in order: tool name format, listed in the artifact's
  manifest, arguments are a small JSON object, at most 20 calls per run, one call at a time.
- The consent card is drawn by the host outside the iframe. Choices: **Allow once**, **Allow while open**
  (forgotten when the document is re-run), **Deny**. Closing the tab counts as a denial.

## Declaring tools

An artifact lists the tools it may request in a manifest block:

```html
<script type="application/artifact-manifest+json">
{"name": "My dashboard", "tools": ["mcp__artifacts__list"]}
</script>
```

Tool names are the ones the agent sees: `mcp__<server>__<tool>`. A broken manifest allows no tools.

## How a call travels (transport "A")

After you allow a call, the plugin sends a visible message into the current session asking the agent
to make exactly that call and to answer with one marked line. The plugin reads only assistant
messages for that line and hands the parsed JSON back to the artifact. The agent's normal permission
rules still apply, so you may see a second approval prompt.

## Limits you should know

- **The manifest is not a security boundary.** The artifact writes it, so a hostile artifact can list
  anything. Your click on the consent card is the boundary. Read the tool name and arguments.
- **Prompt injection.** The arguments come from untrusted code and are placed into a message the
  agent reads. The message tells the agent to treat them as data, which reduces but does not remove
  the risk. Do not allow tools that can do damage unless you trust the artifact.
- **Results pass through the model.** The agent could in principle alter or invent a result.
  Treat a result as a report from the agent, not as raw tool output.
- **Slow and costs tokens.** Each call is a model turn. This suits actions, not live dashboards.
- **One call at a time**, and the wait ends after two minutes.
- Calls run in the session that owns the tab. If that session is busy, the request queues behind it.
- Sharing is described in the next section. Until the company service exists it works only against the local development server.

## Sharing

In **Share…**, select people or groups and choose **Viewer** or **Editor**, or grant **Co-owner** to
individual people. Viewer is read-only and the default. Editors and co-owners can publish new versions
via the service; a downloaded copy does not have a publishing workflow. Co-owners can manage access
from a downloaded copy using **Sharing… → Save access**. Only the original owner can permanently delete
the shared artifact (**Stop sharing**, confirmed with a second click).

**Everyone in the company** gives others read-only access without removing individual permissions.
To edit individual grants, temporarily select **Only people I choose** in the panel. Switch back before
saving to retain company-wide access. For a locally linked source, editing the file and pressing
**Update** publishes a new version and saves access changes.

Artifacts render locally in the viewer's sandbox. The service only stores the shared content; for
folders it stores each file under that version's Blob prefix. Tool calls run under the viewer's
permissions. Nothing is uploaded until someone intentionally shares it through the Share panel or
its human command.

The **Artifacts** section in the left sidebar, above **Workspaces**, lists artifacts presented in the
active workspace. Click an item to open its preview. Click **Refresh shared artifacts** to see incoming
shares and published artifacts that do not already have a local entry. Opening a shared row checks
access again, downloads the current version, and renders it locally. The downloaded copy still shows
who shared it and offers **Get latest**. Local items work without a sharing service. The list records
new presentations and older items you reopen from a card; it does not scan the workspace for HTML.

**Open chat** takes you to the thread associated with the artifact. A newly presented artifact links to
its original thread; for older entries the first reopening records a link. A shared item links to the
recipient’s own chat on its first open, not the publisher’s chat. These links stay in the workspace
catalog and are not uploaded with the artifact.

Setup (development): start the local service (`node artifact-service/src/dev-server.js`) and put this in
`artifact-sharing.json` in the profile folder: `{"mode":"dev","url":"http://127.0.0.1:8787","user":"alice"}`.
The development server has made-up people (alice, bob, carol, dave) and is not secure.

Setup (company): once devops has the service and the Entra app registrations, put this in the same file:
`{"mode":"entra","url":"https://<service address>","tenantId":"<guid>","clientId":"<guid>","apiClientId":"<guid>","people":true}`.
`clientId` is the sign-in registration, `apiClientId` the service's. The first Share then shows a
Microsoft page address and a short code; you finish the real sign-in (SSO, MFA) on Microsoft's page and try
again. No password ever reaches this plugin. The refresh token is kept in `artifact-sharing.tokens.json` in
the profile folder (readable only by you) and lasts about 90 days of use. `"people": true` fills the people
picker from your directory and needs the delegated Graph permissions User.ReadBasic.All and Group.Read.All,
with admin consent. Without it the picker stays empty. This path has only been tested against a fake Entra.

Files kept: `<workspace>/.grotta/state.json` (what the bar shows), `.grotta/last-result.json`, and
`.grotta/shared/` (copies fetched from the service). The map of which file is which shared artifact is
kept in the profile folder, out of the agent's reach.

## Tests

`test/core.test.mjs` (pure logic, 97 checks), `test/render.test.mjs` (the tab body and transcript card
in a DOM, 73), `test/host.test.mjs` (file checks and the registered tool and command, 42),
`test/sharing.test.mjs`, `test/commands.test.mjs` and `test/entra.test.mjs` (the sharing engine and
command against the real service code, and the Entra sign-in against a fake Entra; 12, 11 and 11) and `test/share-ui.test.mjs` (the Share panel end to end in a DOM, 29) passed during development. `examples/bridge-demo.html` is a
test page for the bridge; ask the agent to present it to try each layer. They run in Node and are not
shipped. They do not exercise the live harness slots or a real agent, so the first run in the app is
the real check.
