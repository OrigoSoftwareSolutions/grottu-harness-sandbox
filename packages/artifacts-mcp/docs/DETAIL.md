# Artifacts (Entra SSO)

Gives the agent tools to publish HTML artifacts to your organisation's own artifact service (`services/artifact-service`), protected by Microsoft Entra ID. No second identity store and no secrets in chat.

![Artifacts preview](preview.svg)

## How it works

The server is wired in by `@origo/harness` and runs on the harness's own bundled Node, with the profile folder as its working directory. It reads the same `artifact-sharing.json` as the Artifact tab (written by the Origo installer from the organisation's tenant config) and reuses the tab's service client, so the agent and the tab share one sign-in and one token cache (`artifact-sharing.tokens.json` next to the settings file).

Sign-in uses the device-code flow: the first call returns a URL and a one-time code, the user finishes on Microsoft's page, and later calls refresh silently. Artifacts default to private; `scope: "org"` opens them to everyone assigned to the artifact app, and group grants use Entra group object ids, which stay stable across renames. The service itself scans every upload for credentials and refuses them.

## Tools

| Tool | Purpose |
| --- | --- |
| `login` | Report who is signed in, or start device-code sign-in (URL and one-time code). |
| `publish` | Publish a local HTML file; `private` or `org`, plus optional per-group grants. |
| `share` | Give an Entra group `viewer` or `editor` on an artifact you own (replaces that group's earlier role). |
| `list` | List artifacts visible to the signed-in user. |

## Setup

Nothing to configure in the harness. The organisation's admin creates the Entra app registrations and deploys the service with `services/artifact-service/infra`, then the installer writes the settings on each machine. See the repository README.
