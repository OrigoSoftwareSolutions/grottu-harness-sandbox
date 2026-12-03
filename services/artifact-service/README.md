# Artifact service

Private storage and sharing for HTML artifacts created in Grótta. One small Node
service (no npm dependencies, Node 20 or newer), Azure Blob Storage behind it,
Entra ID in front of it.

## How it protects the data

Every request must carry an Entra access token. The service verifies it itself:
RS256 signature against your tenant's published keys, issuer, tenant, audience (this
service only), expiry, and the `artifacts.access` scope. Tokens issued for Microsoft
Graph or any other API are refused. There is no other way in: no passwords, no API
keys, no shared links, no anonymous routes except `/healthz`.

Each artifact has a prefix in blob storage: `meta.json` (owner, sharing list, version
list) and an immutable prefix per saved version, with one blob per uploaded file.
Access is decided per request from `meta.json`. A user without access gets `404`, the
same as for an artifact that does not exist. The artifact id is not a credential.

The service never executes artifacts or serves them as pages. Single HTML files are
returned as `application/octet-stream` and folders as JSON, both with `nosniff` and a
`sandbox` CSP. Grótta is responsible for local rendering. The service scans decoded
files for common credential patterns on every publish and update; the caller cannot
turn that off.

Writing is restricted to people holding the `Artifact.Publisher` app role. Everyone
else assigned to the app can open what has been shared with them.

## What devops needs to set up

### 1. API app registration ("Grótta Artifacts API")

- Application ID URI: the default `api://<client-id>`.
- Expose one delegated scope named `artifacts.access` (consent: admins and users).
- In the manifest set `requestedAccessTokenVersion` to `2`. Without this the tokens
  are v1 and the service will refuse them.
- Add an app role `Artifact.Publisher`, allowed member types: Users/Groups.
- In the manifest set `groupMembershipClaims` to `ApplicationGroup`. Tokens then carry
  only the groups assigned to the app, which avoids the "too many groups" overage that
  would otherwise silently drop group sharing for some users.

### 2. Enterprise application for the API

- **Assignment required: Yes.** This is the main gate. Anyone not assigned cannot get
  a token at all.
- Assign the company-wide group as users. Assign the people who may publish to the
  `Artifact.Publisher` role. Any group you want to share artifacts with must also be
  assigned to the app (needed for the `ApplicationGroup` claim).
- Apply your Conditional Access policy (MFA, compliant device) to this app.

### 3. Client app registration ("Grótta Artifacts Client")

- Platform: mobile and desktop application. Allow public client flows: **Yes** (the
  sign-in uses the device-code flow, so no secret is stored on anyone's machine).
- API permission: the delegated `artifacts.access` scope, with admin consent granted.
- On the API registration, add this client under "Authorized client applications" so
  users are never prompted for consent.
- Optional, for the people picker in Grótta: delegated Microsoft Graph permissions
  `User.ReadBasic.All` and `Group.Read.All`, with admin consent. Without them people can
  still sign in and share, but the picker stays empty. Only groups assigned to the API's
  enterprise application can grant access (see `ApplicationGroup` above), so assign any
  group people should be able to share with.

Put the tenant id, the API client id and the client id in the organisation's `tenant.json` (see
`docs/admin-and-user-guide.md`, step 6). They are identifiers,
not secrets.

### 4. Storage

- A storage account with a private container named `artifacts`. No anonymous access.
- Disable shared-key access on the account, so only Entra identities can reach it.
- Turn on blob soft delete and versioning (our own delete is real; this is the safety net).
- Restrict the account firewall to the VM's network.
- Give the VM's managed identity the role **Storage Blob Data Contributor**, scoped to
  that container only.

### 5. The VM

- Node 20 or newer. Copy this directory to `/opt/artifact-service`.
- Run it as an unprivileged user with the environment below, listening on loopback.
- Put your usual TLS reverse proxy in front. Internal network or VPN only; that is a
  second wall behind SSO. The service sends `Strict-Transport-Security` and never
  accepts browser cross-origin requests.
- Ship stdout to your log pipeline. It writes one JSON line per request (time, user
  object id, user name, action, artifact id, status, IP). Tokens and content are
  never logged.

```
ENTRA_TENANT_ID=<tenant guid>
ENTRA_API_CLIENT_ID=<API registration client id>
AZURE_STORAGE_ACCOUNT=<account name>
AZURE_STORAGE_CONTAINER=artifacts
# Only if the VM has several managed identities:
# AZURE_IDENTITY_CLIENT_ID=<guid>
# Optional: BIND=127.0.0.1  PORT=8080  RATE_LIMIT_PER_MINUTE=300
```

Example systemd unit:

```
[Service]
User=artifacts
EnvironmentFile=/etc/artifact-service.env
ExecStart=/usr/bin/node /opt/artifact-service/src/server.js
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
```

The service refuses to start if any required setting is missing or malformed.

## HTTP interface (all under `/v1/artifacts`, bearer token required)

`GET /` lists what you may see. `POST /` publishes (publisher role).
`GET /:id` shows details. `PUT /:id/content` adds a version (editor or owner).
`PUT /:id/acl` sets sharing (original owner or co-owner). `DELETE /:id` permanently deletes the folder (original owner only).

Publish and update accept either `content` (a single HTML string) or `files`
(an array of `{path, data}`), never both. Folder `data` is canonical standard base64,
including padding when required. A folder contains a root `index.html`, at most
128 files, and at most 2 MiB of decoded data. Relative paths are `/`-separated and at
most 200 ASCII characters; segments start with a letter, digit, `_`, or `-` and
continue with those characters or dots. Segments cannot end in a dot or use DOS
device names. Case-insensitive file/directory collisions and file paths that are
parents of other paths are rejected. Paths retain their validated original case.

`GET /:id/content[?v=n]` returns legacy HTML bytes; `GET /:id/bundle[?v=n]` returns
`{files, version, sha256, role}` for a folder. Both default to the latest version
and return `415` for the other format after checking access. A folder checksum is
SHA-256 of UTF-8 `JSON.stringify(files)`, with files sorted by path by code-unit
comparison and object keys ordered `path`, then `data`.

Sharing entries are `{type: "user"|"group", id: <Entra object id>, role: "viewer"|"editor"|"owner"}`
plus a `scope` of `private` or `org` (everyone assigned to the app can view). An `owner`
grant can name an individual only; it adds a co-owner who can publish versions and manage grants.
The original owner is never replaced by an ACL change. Both receive effective `role: "owner"`
and the ACL; `can_delete` is true only for the original owner.

## Tests

`node --test test/` runs the service tests with no setup. They cover token
validation, access control, folder format and path validation, concurrent edits,
rate limiting, and the Azure adapter against a local fake of the blob REST interface.

## Known limits, stated plainly

- **Not yet run against a real Azure account or tenant.** The Azure adapter is tested
  against a fake, and token checks against locally forged tokens. Someone should run
  the first real publish, read, and revoke before anyone relies on it.
- The artifact list is cached for 15 seconds. Opening an artifact always reads fresh
  access rules, so revoking takes effect immediately for content; only the list view
  can lag briefly.
- Designed for one instance. Several would work for reading and editing, because blob
  ETags guard concurrent edits, but the list cache and the rate limit are kept per instance.
- Please have your security team review `src/auth.js` and `src/app.js` before
  production use.
