# Origo harness

The Origo / Grótta distribution of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It ships as a layer on top of the stock app and never modifies the app itself, so DeepSeek's own updater keeps working, and Origo updates arrive through a package feed.

Grótta is an ordinary model provider. The first-run gate creates it on the Models page as "Grótta" (OpenAI-compatible, key in `GROTTA_API_KEY`) from the endpoint, key and model the user enters, and makes it the default model. The DeepSeek API route is switched off. Out of the box it gives you a connection gate (nobody uses the harness until Entra, the artifact service, blob storage and Grótta all answer HTTP 200), the Grótta brand, Grótta inference as the default model, the Artifact tab and an artifacts MCP server with Entra ID sign-in, compaction that does not trigger on model switches, and all DeepSeek telemetry switched off.

**Setting it up:** see [docs/admin-and-user-guide.md](docs/admin-and-user-guide.md), a step-by-step guide for an organisation's administrator and for users.

## How it fits together

`@origo/harness` is the only bundle a profile lists. Its `cordis.patch.yml` wires in the other packages (`setup`, `artifact-bridge`, `artifacts-mcp`, `grotta-brand`, `compaction-no-switch`), so a new release can add or change bundles without anyone editing their profile.

Nothing in the packages is specific to one organisation. Each machine's connection details (artifact service URL, Entra ids) live in `artifact-sharing.json` in its profile, and the Grótta API key in DeepSeek Harness's own credential store. Updates never overwrite either.

## The connection gate

`@origo/setup` covers the whole window until six fixed checks have all returned HTTP 200 once on that machine: the Entra tenant, the artifact service, the Grótta key, work-account sign-in, the service accepting that sign-in, and blob storage (the service writes, reads and deletes a probe blob through its own managed identity). The first time, it shows a form; an administrator's tenant config can be pasted in instead of typing the IDs. It saves only when every check passes. After that first pass it never blocks again: it keeps checking at launch and every 5 minutes, and when something fails the user gets a banner saying what failed and what to do, and the agent gets the same as a notice on its next step (once per change, and once on recovery). Everything stays changeable: Grótta's key, endpoint and models on the Models page like any model (the gate checks whatever is set there), and the artifact connection in the **Grótta connection** section in Settings. Each part is checked and saved on its own, the work account can sign out and in, the key can be forgotten, and a computer can be reset to first run. No model is involved and no Azure or storage secret is ever asked for. See `packages/setup/README.md`.

It is a gate in the desktop app, not a security boundary: someone who edits their own profile files or runs the `dsh` command line can get past it. What actually protects the resources is on the server side: the Grótta key, Entra app assignment and the artifact service's token checks.

Each customer runs their own artifact service in their own Azure subscription (`services/artifact-service`), so their artifacts never leave their tenant.

## Setting up a customer

Their admin does this once, in their own tenant:

```sh
cd services/artifact-service
bash infra/setup-entra.sh --people            # creates the two app registrations, prints ids
az group create -n rg-grotta-artifacts -l swedencentral
az deployment group create -g rg-grotta-artifacts -f infra/main.bicep \
  -p name=<shortname> apiClientId=<API client id from setup-entra.sh>
zip -r /tmp/artifact-service.zip src package.json
az webapp deploy -g rg-grotta-artifacts -n <webAppName output> --src-path /tmp/artifact-service.zip --type zip
```

Then they fill in a tenant config from `config/tenant.example.json` with the printed ids and the `serviceUrl` output, and assign users in Entra as `setup-entra.sh` describes. `services/artifact-service/README.md` explains every security setting.

## Installing on a machine

The normal way is the installers in `installers/`: a `.pkg` for Mac and an `.msi` for Windows, published on each GitHub Release. They need nothing but DeepSeek Harness, and they finish setup by themselves when it is first opened. A `tenant.json` next to the installer pre-fills the connection gate. See `installers/README.md`. The script below is the manual alternative.


Install DeepSeek Harness, open it once, quit it, then run:

```sh
sh install.sh install                       # the app then asks for the connection details
sh install.sh install --config tenant.json  # or pre-fill them from the administrator's file
```

Restart DeepSeek Harness. The "Connect Grótta" gate asks for whatever is missing (connection details, Grótta API key, work-account sign-in) and opens the app once every connection returns HTTP 200. `install.sh` runs the installer with the app's own bundled Node and pnpm, so nothing else needs to be installed.

## Updates

`sh install.sh update` pulls the newest release on the machine's channel (`latest` for customers, `beta` for Origo). The installer refuses a release whose `origo.dshCompat` range (in `packages/harness/package.json`) does not include the installed DeepSeek Harness version, so a DeepSeek update that is not yet tested never gets a broken setup. `sh install.sh status` shows both versions.

To release: bump the package versions, push a tag `v<version>`, and the Publish workflow puts it on `beta`. Promote the same versions to customers by running the workflow manually with `channel=latest`.

When DeepSeek ships a new harness version, test it on a Mac with `pnpm test:mac`, then widen `dshCompat` and release. `compaction-no-switch` and `grotta-brand` depend on DeepSeek internals and are the parts most likely to need changes.

## Developing

```sh
pnpm install
pnpm test                      # everything that runs without the app
pnpm test:mac                  # also the tests that load the installed app (needs REACT_DIR for render tests)
node packages/installer/install.mjs install --source . --config config/tenant.json   # install this checkout into your own profile
```

`--source` packs the local packages and installs them through pnpm overrides, exactly as a feed install would, without publishing anything. Add `--replace-local` once to remove an older hand-linked `@local/*` setup.

`packages/cua-mcp` (Cua Spaces computer use) is kept as an optional, separate bundle and is not part of `@origo/harness`.
