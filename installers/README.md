# Installers

Mac (`.pkg`) and Windows (`.msi`) installers for Grótta for DeepSeek Harness. Built and verified by `.github/workflows/installers.yml`. On a version tag, that workflow attaches both installers and `artifact-service.zip` (for organisation admins) to a GitHub Release.

## What they do

The installers are bootstrappers. They always install the newest Origo release from the Origo feed whose tested DeepSeek Harness range includes the DeepSeek Harness on that machine. They keep doing so as either side updates.

- **DeepSeek Harness missing:** the installer fetches the latest from DeepSeek's own update feed and installs it. It only keeps a correctly signed app, and never updates DeepSeek Harness itself; DeepSeek's own updater does that. Device management can switch this off: on macOS with a `skip-deepseek-install` file next to `tenant.json`.
- **Per-user sync:** a LaunchAgent on macOS, a scheduled task on Windows. It runs at login and every 5 minutes, using DeepSeek Harness's own bundled Node.
- **Feed checks:** the feed is asked at most hourly, and immediately when DeepSeek Harness has updated itself. Each time, the sync installs the newest release on the channel that is tested with the DeepSeek Harness version on the machine.
- **Nothing compatible yet:** when DeepSeek Harness is newer than any Origo release, the current release stays in place. The user gets one notification. The sync moves on as soon as Origo publishes a matching release.
- **Offline fallback:** both installers carry the same payload (`build-payload.mjs`): every package pre-packed, the installer logic and a manifest naming the feed. This bundled release is only used when the feed cannot be reached, and only if it is newer than what is installed and compatible.
- **No downgrades.** If DeepSeek Harness has never been opened, there is no profile yet, so the sync waits and tries again.
- **Notifications:** after an install or update, the user is asked to restart DeepSeek Harness.

After the restart, the **Connect Grótta** gate does the rest of the setup.

## The organisation's tenant config

A `tenant.json` (see `config/tenant.example.json`) only pre-fills the gate. It never overwrites settings a user has already saved.

- **macOS:** put it next to the `.pkg`, or deploy it to `/Library/Application Support/Origo/Grotta Harness/tenant.json` with device management.
- **Windows:** put it next to the `.msi`, or install with `msiexec /i Grotta-for-DeepSeek-Harness-<v>.msi /qn ORIGO_TENANT="C:\path\tenant.json"`.

## Building by hand

```sh
node installers/build-payload.mjs --out installers/dist/payload --feed <feed url>
sh installers/macos/build-pkg.sh installers/dist/payload installers/dist          # on a Mac
pwsh installers/windows/build-msi.ps1 -PayloadDir installers/dist/payload -OutDir installers/dist   # on Windows, with WiX 5
```

Signing: `build-pkg.sh` signs when `DEVELOPER_ID_INSTALLER` is set and notarizes with `NOTARY_*`. The `.msi` is signed in CI with Azure Trusted Signing. Unsigned builds work, but macOS and Windows warn users about them.

## Removing

- **macOS:** run `sudo "/Library/Application Support/Origo/Grotta Harness/uninstall.sh"`.
- **Windows:** uninstall from Settings → Apps.

Both remove the installer files and the sync. Users' DeepSeek Harness profiles are left as they are.

## Not yet verified on real machines

These are checked by the verify jobs the first time CI runs:

- **Windows paths:** where DeepSeek Harness installs on Windows, and where its bundled `node.exe` sits.
- **Intel-Mac feed:** only the Apple Silicon and Windows feeds have been read so far. DeepSeek's feeds are `feeds/mac-arm64`, `feeds/mac-x64` and `feeds/win-x64`, each serving `stable-mac.yml` or `stable.yml` (formerly `nightly*`); downloads are checked against the feed's `sha512` and the vendor's code signature.
- **WiX syntax:** the WiX 5 syntax for per-user files and the quiet custom actions.
