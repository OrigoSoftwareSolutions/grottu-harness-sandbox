#!/usr/bin/env node
// Origo installer for DeepSeek Harness.
//
// Turns a stock DeepSeek Harness profile into the Origo / Grótta distribution:
// adds the @origo/harness bundle from the Origo feed, writes the organisation's
// artifact settings, and installs with the harness's own bundled pnpm.
// Never touches the DeepSeek app itself, so DeepSeek's updater keeps working.
//
//   install  [--config <tenant.json>]    first install; without a config the connection gate asks for it
//   update                                pull the newest compatible release from the feed
//   sync     [--bundle <payload>]         what the Mac and Windows installers run (at install, at login
//                                         and every few minutes): install the newest Origo release from
//                                         the feed that is tested with this machine's DeepSeek Harness;
//                                         the bundled payload is only an offline fallback. Never
//                                         downgrades. Asks the feed at most hourly, and at once when
//                                         DeepSeek Harness has updated itself. Exits 3 while DeepSeek
//                                         Harness has not created a profile yet.
//   status                                show what is installed
//
// Options:
//   --registry <url>   Origo package feed (default: the tenant config's "registry")
//   --channel <name>   release channel, e.g. latest or beta (default: tenant config, else latest)
//   --profile <dir>    DSH profile folder (default ~/.dsh/profiles/desktop)
//   --app <path>       DeepSeek Harness app (default: found by bundle id / usual install folders)
//   --source <repo>    install from a local checkout of this repo instead of the feed (testing)
//   --bundle <dir>     install from an installer payload (pre-packed packages + manifest.json)
//   --pnpm <file>      pnpm entry to use (default: the app's bundled pnpm)
//   --node <file>      node binary to run pnpm with (default: the app's bundled node)
//   --no-install       write the files only; skip running pnpm
//   --replace-local    remove old @local/* bundles from the profile (migrating a hand-built setup)
//   --force            install even if the app version is outside the tested range
//   --now              sync: ask the feed now, even if it was asked within the hour

import { execFileSync } from 'node:child_process';
import { access, copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HARNESS = '@origo/harness';
const BUNDLE_PACKAGES = ['harness', 'artifact-bridge', 'artifacts-mcp', 'compaction-no-switch', 'grotta-brand', 'setup'];
const OVERRIDES_BEGIN = '# >>> origo source overrides (managed by the Origo installer)';
const OVERRIDES_END = '# <<< origo source overrides';

// ---------------------------------------------------------------- small helpers

class UserError extends Error {}
class WaitingError extends Error {} // nothing wrong, just not possible yet (no profile): try again later
class NoCompatibleRelease extends UserError {}
const FEED_CHECK_MS = 60 * 60 * 1000;
const say = (...a) => console.log(...a);
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };
const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));
const writeJson = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n');

function parseArgs(argv) {
  const out = { command: 'install', flags: {} };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('--')) out.command = rest.shift();
  while (rest.length) {
    const a = rest.shift();
    if (!a.startsWith('--')) throw new UserError(`Unexpected argument: ${a}`);
    const key = a.slice(2);
    if (['no-install', 'replace-local', 'force', 'now'].includes(key)) out.flags[key] = true;
    else { if (!rest.length) throw new UserError(`--${key} needs a value`); out.flags[key] = rest.shift(); }
  }
  return out;
}

// Semver compare with prerelease support (a-z ordering, numeric ids numerically).
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v).trim());
  if (!m) throw new Error(`Not a version: ${v}`);
  return { nums: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split('.') : [] };
}
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (!x.pre.length || !y.pre.length) return (y.pre.length ? 1 : 0) - (x.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn && +p !== +q) return +p - +q;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}
export function isCompatible(appVersion, compat) {
  if (!compat) return true;
  if (compat.min && compareVersions(appVersion, compat.min) < 0) return false;
  // A prerelease of the next line (0.3.0-rc.1 against below 0.3.0) is already that line.
  if (compat.below && compareVersions(String(appVersion).replace(/-.*/, ''), compat.below) >= 0) return false;
  return true;
}

// ---------------------------------------------------------------- tenant config

export function validateTenant(t, { needRegistry }) {
  const problems = [];
  if (!t || typeof t !== 'object') throw new UserError('The tenant config must be a JSON object.');
  if (needRegistry && !(typeof t.registry === 'string' && t.registry.startsWith('https://'))) problems.push('"registry" must be the https URL of the Origo package feed');
  if (t.channel !== undefined && !/^[a-z][a-z0-9-]*$/.test(t.channel)) problems.push('"channel" must be a release channel name such as "latest" or "beta"');
  const a = t.artifacts;
  if (a !== undefined) {
    if (!(typeof a.url === 'string' && a.url.startsWith('https://'))) problems.push('"artifacts.url" must be the https address of your artifact service');
    for (const k of ['tenantId', 'clientId', 'apiClientId']) if (!GUID.test(a[k] || '') || /^0{8}-/.test(a[k])) problems.push(`"artifacts.${k}" must be the GUID from your Entra app registration`);
  }
  if (problems.length) throw new UserError('The tenant config has problems:\n  ' + problems.join('\n  '));
  return t;
}

// ---------------------------------------------------------------- app and runtime

const DSH_BUNDLE_ID = 'com.deepseek.dsh';

// Find the installed app instead of assuming a folder: the usual install locations first,
// then (macOS) Spotlight by bundle id, which finds it wherever it was put.
async function findApp() {
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app', path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app'));
  } else if (process.platform === 'win32') {
    for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]) {
      if (base) candidates.push(path.join(base, 'DeepSeek Harness'));
    }
  }
  for (const c of candidates) if (await exists(c)) return c;
  if (process.platform === 'darwin') {
    try {
      const found = execFileSync('mdfind', [`kMDItemCFBundleIdentifier == '${DSH_BUNDLE_ID}'`], { encoding: 'utf8' }).split('\n').filter(Boolean);
      if (found.length) return found[0];
    } catch { /* Spotlight unavailable */ }
  }
  return null;
}

async function firstExisting(paths) {
  for (const p of paths) if (await exists(p)) return p;
  return paths[0];
}

// The app's own runtime: its version (runtime.json, the same file on every platform; Info.plist
// as a fallback on macOS) and the Node and pnpm it ships, so nothing else has to be installed.
async function appInfo(appPath) {
  if (!appPath || !(await exists(appPath))) return null;
  const resources = (await exists(path.join(appPath, 'Contents', 'Resources'))) ? path.join(appPath, 'Contents', 'Resources') : path.join(appPath, 'resources');
  const runtimeDir = path.join(resources, 'runtime', 'primary-runtime');
  let version = null;
  try { version = (await readJson(path.join(runtimeDir, 'runtime.json'))).desktopVersion || null; } catch { /* older layout */ }
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  if (!version && (await exists(plist))) {
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(await readFile(plist, 'utf8'));
    if (m) version = m[1];
  }
  const deps = path.join(runtimeDir, 'dependencies');
  return {
    version,
    node: await firstExisting(process.platform === 'win32'
      ? [path.join(deps, 'node', 'node.exe'), path.join(deps, 'node', 'bin', 'node.exe')]
      : [path.join(deps, 'node', 'bin', 'node'), path.join(deps, 'node', 'node')]),
    pnpm: path.join(deps, 'pnpm', 'bin', 'pnpm.mjs'),
  };
}

function runPnpm({ node, pnpm }, cwd, args) {
  say(`  $ pnpm ${args.join(' ')}`);
  execFileSync(node, [pnpm, ...args], { cwd, stdio: 'inherit', env: { ...process.env, CI: '1' } });
}

// ---------------------------------------------------------------- registry

/**
 * Which release to install: the highest version, up to the channel's release (`latest` for
 * customers, `beta` for Origo), whose tested DeepSeek Harness range includes this machine's
 * version. So a machine always gets the newest Origo release that fits the DeepSeek Harness it
 * has, and moves on by itself when either side updates.
 * @returns {{ version: string, compat?: object } | { error: string }}
 */
export function pickRelease(meta, channel, appVersion) {
  const tag = meta && meta['dist-tags'] ? meta['dist-tags'][channel] : undefined;
  if (!tag) return { error: `The feed has no "${channel}" release of ${HARNESS}.` };
  const candidates = Object.entries((meta && meta.versions) || {})
    .filter(([v]) => { try { return compareVersions(v, tag) <= 0; } catch { return false; } })
    .filter(([, m]) => !appVersion || isCompatible(appVersion, m && m.origo && m.origo.dshCompat))
    .sort(([a], [b]) => compareVersions(b, a));
  if (candidates.length === 0) {
    const c = meta.versions?.[tag]?.origo?.dshCompat;
    return { error: `No Origo release is tested with DeepSeek Harness ${appVersion} yet (the newest, ${tag}, is tested with ${c ? c.min + ' up to ' + c.below : 'other versions'}).` };
  }
  const [version, m] = candidates[0];
  return { version, compat: m && m.origo && m.origo.dshCompat };
}

async function fetchPackument(registry) {
  // The package name escaped as npm clients send it: @origo%2fharness.
  const url = registry.replace(/\/?$/, '/') + HARNESS.replace('/', '%2f');
  let res;
  try { res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) }); }
  catch (error) { throw new UserError(`Could not reach the Origo feed (${url}): ${error && error.message}`); }
  if (!res.ok) throw new UserError(`Could not read ${HARNESS} from the feed (${res.status} ${url}).`);
  return res.json();
}

async function registryRelease(registry, channel, appVersion) {
  const picked = pickRelease(await fetchPackument(registry), channel, appVersion);
  if (picked.error) throw new NoCompatibleRelease(picked.error);
  return picked;
}

// ---------------------------------------------------------------- profile edits

async function backup(profile, names) {
  const dir = path.join(profile, '.origo-backup', new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(dir, { recursive: true });
  for (const n of names) if (await exists(path.join(profile, n))) await copyFile(path.join(profile, n), path.join(dir, n));
  return dir;
}

async function writeNpmrc(profile, registry) {
  const file = path.join(profile, '.npmrc');
  const lines = (await exists(file)) ? (await readFile(file, 'utf8')).split('\n').filter((l) => l.trim() && !l.startsWith('@origo:registry=')) : [];
  if (registry) lines.push(`@origo:registry=${registry}`);
  await writeFile(file, lines.join('\n') + '\n');
}

async function writeOverrides(profile, overrides) {
  const file = path.join(profile, 'pnpm-workspace.yaml');
  let text = (await exists(file)) ? await readFile(file, 'utf8') : 'packages:\n  - .\n';
  const start = text.indexOf(OVERRIDES_BEGIN);
  if (start !== -1) {
    const end = text.indexOf(OVERRIDES_END, start);
    text = text.slice(0, start) + text.slice(end === -1 ? text.length : end + OVERRIDES_END.length + 1);
  }
  // The harness starts the artifacts MCP server from node_modules/@origo/... in the profile,
  // which needs a flat (hoisted) node_modules.
  if (/^nodeLinker:/m.test(text)) text = text.replace(/^nodeLinker:.*$/m, 'nodeLinker: hoisted');
  else text = text.replace(/\n*$/, '\n') + 'nodeLinker: hoisted\n';
  if (overrides) {
    if (/^overrides:/m.test(text)) throw new UserError(`${file} already has an overrides: section; remove it or install from the feed.`);
    const body = Object.entries(overrides).map(([k, v]) => `  '${k}': '${v}'`).join('\n');
    text = text.replace(/\n*$/, '\n') + `${OVERRIDES_BEGIN}\noverrides:\n${body}\n${OVERRIDES_END}\n`;
  }
  await writeFile(file, text);
}

async function editPackageJson(profile, spec, { replaceLocal }) {
  const file = path.join(profile, 'package.json');
  const pkg = await readJson(file);
  pkg.dependencies ||= {};
  pkg.dsh ||= {}; pkg.dsh.profile ||= {}; pkg.dsh.profile.bundles ||= [];
  const ours = new Set(BUNDLE_PACKAGES.map((p) => `@origo/${p}`));
  let bundles = pkg.dsh.profile.bundles.filter((b) => !ours.has(b) || b === HARNESS);
  for (const dep of Object.keys(pkg.dependencies)) if (ours.has(dep) && dep !== HARNESS) delete pkg.dependencies[dep];
  if (replaceLocal) {
    bundles = bundles.filter((b) => !b.startsWith('@local/'));
    for (const dep of Object.keys(pkg.dependencies)) if (dep.startsWith('@local/')) delete pkg.dependencies[dep];
  }
  if (!bundles.includes(HARNESS)) bundles.push(HARNESS);
  pkg.dsh.profile.bundles = bundles;
  pkg.dependencies[HARNESS] = spec;
  await writeJson(file, pkg);
  return pkg;
}

// The profile cordis.patch.yml is the user's own layer and wins over the bundle. Warn about
// rows there that would shadow what @origo/harness ships, instead of silently editing them.
async function shadowedRows(profile) {
  const file = path.join(profile, 'cordis.patch.yml');
  if (!(await exists(file))) return [];
  const ids = [...(await readFile(file, 'utf8')).matchAll(/^\s*-?\s*id:\s*['"]?([\w-]+)/gm)].map((m) => m[1]);
  const shipped = ['llm-deepseek', 'llm-pi-ai', 'agent-default-model', 'compaction-basic', 'compaction-no-switch', 'ui-brand-official', 'grotta-brand', 'artifact-bridge', 'artifacts-mcp-server'];
  return [...new Set(ids.filter((id) => shipped.includes(id)))];
}

// ---------------------------------------------------------------- commands

// Pack the local packages. Each file name carries a hash of its contents: pnpm keeps an installed
// file: package whose path has not changed, so without it a re-install would keep stale code.
async function packSource(source, runtime, outDir) {
  await rm(outDir, { recursive: true, force: true });
  const staging = path.join(outDir, 'staging');
  await mkdir(staging, { recursive: true });
  const tarballs = {};
  for (const name of BUNDLE_PACKAGES) {
    const dir = path.join(source, 'packages', name);
    if (!(await exists(path.join(dir, 'package.json')))) throw new UserError(`${dir} is not a package; is --source the repo root?`);
    runPnpm(runtime, dir, ['pack', '--pack-destination', staging]);
  }
  for (const f of await readdir(staging)) {
    const m = /^origo-(.+?)-(\d+\.\d+\.\d+[^]*?)\.tgz$/.exec(f);
    if (!m || !BUNDLE_PACKAGES.includes(m[1])) continue;
    const hash = createHash('sha256').update(await readFile(path.join(staging, f))).digest('hex').slice(0, 12);
    const target = path.join(outDir, `origo-${m[1]}-${m[2]}-${hash}.tgz`);
    await rename(path.join(staging, f), target);
    tarballs[`@origo/${m[1]}`] = 'file:' + target;
  }
  await rm(staging, { recursive: true, force: true });
  return tarballs;
}

const PLACEHOLDER_FEED = /ORIGO_(ORG|PROJECT|FEED)/;

/** An installer payload: manifest.json plus pre-packed packages (file names carry content hashes). */
async function readBundle(dir) {
  const manifest = await readJson(path.join(dir, 'manifest.json')).catch(() => { throw new UserError(`${dir} is not an installer payload (no manifest.json).`); });
  for (const name of BUNDLE_PACKAGES) {
    const file = manifest.packages?.[`@origo/${name}`];
    if (!file || !(await exists(path.join(dir, 'packages', file)))) throw new UserError(`The installer payload is missing @origo/${name}.`);
  }
  return manifest;
}

/** Copy the payload's packages into the profile, so the profile keeps working if the payload goes. */
async function copyBundle(dir, manifest, outDir) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const tarballs = {};
  for (const [name, file] of Object.entries(manifest.packages)) {
    await copyFile(path.join(dir, 'packages', file), path.join(outDir, file));
    tarballs[name] = 'file:' + path.join(outDir, file);
  }
  return tarballs;
}

const profileDir = (flags) => path.resolve(flags.profile || path.join(os.homedir(), '.dsh', 'profiles', 'desktop'));

async function installedHarness(profile) {
  try { return await readJson(path.join(profile, 'node_modules', '@origo', 'harness', 'package.json')); } catch { return null; }
}

async function install(flags, { update = false, release = null } = {}) {
  const profile = profileDir(flags);
  if (!(await exists(path.join(profile, 'package.json')))) {
    throw new WaitingError(`No DeepSeek Harness profile at ${profile} yet. Open DeepSeek Harness once (so it creates its profile), then run this again.`);
  }
  const bundleDir = flags.bundle ? path.resolve(flags.bundle) : null;
  const manifest = bundleDir ? await readBundle(bundleDir) : null;
  const app = await appInfo(flags.app || (await findApp()));
  const runtime = { node: flags.node || app?.node || process.execPath, pnpm: flags.pnpm || app?.pnpm };
  const willInstall = !flags['no-install'];
  if (willInstall && !(runtime.pnpm && (await exists(runtime.pnpm)))) {
    throw new UserError('Could not find pnpm. Pass --app with the DeepSeek Harness location, or --pnpm with a pnpm entry file.');
  }

  // Tenant config is optional: given on install it pre-fills the connection gate, and it is
  // remembered in the profile for updates. Without one, the gate asks the user for everything.
  const remembered = path.join(profile, 'origo-tenant.json');
  const tenantFile = flags.config ? path.resolve(flags.config) : remembered;
  if (flags.config && !(await exists(tenantFile))) throw new UserError(`No tenant config at ${tenantFile}.`);
  const fromFile = (await exists(tenantFile)) ? await readJson(tenantFile) : {};
  const tenant = validateTenant({
    ...fromFile,
    ...(flags.registry ? { registry: flags.registry } : {}),
    ...(flags.channel ? { channel: flags.channel } : {}),
  }, { needRegistry: false });
  // Where releases come from: the tenant's feed, else the one the installer was built with.
  const feed = feedFor(tenant, manifest);
  if (!manifest && !flags.source && !feed) throw new UserError('No Origo feed is configured: pass --registry, or a tenant config with "registry".');
  const channel = tenant.channel || 'latest';

  // Compatibility gate: only install a release tested with this DeepSeek Harness version.
  let compat, label;
  if (manifest) {
    compat = manifest.dshCompat;
    label = `${HARNESS}@${manifest.version} (installer)`;
  } else if (flags.source) {
    compat = (await readJson(path.join(flags.source, 'packages', 'harness', 'package.json'))).origo?.dshCompat;
    label = 'local source';
  } else {
    // The newest release on the channel that is tested with this machine's DeepSeek Harness.
    release = release || await registryRelease(feed, channel, app?.version);
    compat = release.compat; label = `${HARNESS}@${release.version} (${channel})`;
  }
  if (app?.version && !isCompatible(app.version, compat)) {
    const msg = `${label} is tested with DeepSeek Harness ${compat.min} up to (not incl.) ${compat.below}; this machine has ${app.version}.`;
    if (!flags.force) throw new UserError(msg + ' Nothing was changed. Wait for a compatible Origo release, or pass --force.');
    say('WARNING: ' + msg);
  }

  const saved = await backup(profile, ['package.json', 'cordis.patch.yml', '.npmrc', 'pnpm-workspace.yaml', 'artifact-sharing.json', 'pnpm-lock.yaml', 'origo-tenant.json']);
  say(`Backed up the current profile files to ${saved}`);

  let spec = channel;
  if (manifest) {
    // Install exactly what the installer carries; the feed is kept for later updates.
    const tarballs = await copyBundle(bundleDir, manifest, path.join(profile, '.origo-bundle'));
    spec = tarballs[HARNESS];
    await writeOverrides(profile, tarballs);
    await writeNpmrc(profile, feed);
  } else if (flags.source) {
    const tarballs = await packSource(path.resolve(flags.source), runtime, path.join(profile, '.origo-source'));
    spec = tarballs[HARNESS];
    await writeOverrides(profile, tarballs);
    await writeNpmrc(profile, null);
  } else {
    await writeOverrides(profile, null);
    await writeNpmrc(profile, feed);
    spec = release.version; // exact: the compatible release picked above, not whatever the tag points at
  }
  await editPackageJson(profile, spec, { replaceLocal: !!flags['replace-local'] });
  if (tenantFile !== remembered || !fromFile.registry) await writeJson(remembered, { ...tenant, ...(feed && !tenant.registry ? { registry: feed } : {}) });
  // The tenant config only pre-fills: settings the user (or the gate) already saved are kept,
  // so re-running an installer never undoes a later change.
  const sharing = path.join(profile, 'artifact-sharing.json');
  if (tenant.artifacts && !(await exists(sharing))) {
    const a = tenant.artifacts;
    await writeJson(sharing, { mode: 'entra', url: a.url, tenantId: a.tenantId, clientId: a.clientId, apiClientId: a.apiClientId, people: a.people === true });
  }

  if (willInstall) {
    // The installer changes the profile's dependencies on purpose, so the lockfile must follow
    // (pnpm freezes it by default when CI is set, which this sets to avoid interactive prompts).
    runPnpm(runtime, profile, ['install', '--no-frozen-lockfile']);
  }

  const shadowed = await shadowedRows(profile);
  say('');
  say(update ? 'Origo harness updated.' : 'Origo harness installed.');
  if (shadowed.length) say(`Note: your own cordis.patch.yml also sets ${shadowed.join(', ')}; those local rows win over what Origo ships.`);
  if (!update) {
    say('Next: restart DeepSeek Harness. The "Connect Grótta" dialog asks for anything still missing');
    say('(Grótta API key, work-account sign-in) and opens the app once every connection answers.');
    say('NOTIFY: Restart DeepSeek Harness to finish setting up Grótta.');
  } else {
    say('Restart DeepSeek Harness to load the new version.');
    say('NOTIFY: A Grótta update is installed. Restart DeepSeek Harness to use it.');
  }
}

function feedFor(tenant, manifest) {
  if (tenant && tenant.registry) return tenant.registry;
  if (manifest && manifest.feed && !PLACEHOLDER_FEED.test(manifest.feed)) return manifest.feed;
  return null;
}

/**
 * What the platform installers run, at install time, at login and every few minutes. Brings this
 * user's profile to the newest Origo release from the feed that is tested with the DeepSeek Harness
 * on this machine. The feed is asked at most hourly, and at once when DeepSeek Harness has updated
 * itself (its version changed since the last check). When the feed cannot be reached, the release
 * bundled with the installer is used if it is newer and compatible. Never downgrades.
 *
 * Lines starting with "NOTIFY: " are for the user; the platform scripts show them as notifications.
 */
async function sync(flags) {
  const manifest = flags.bundle ? await readBundle(path.resolve(flags.bundle)) : null;
  const profile = profileDir(flags);
  if (!(await exists(path.join(profile, 'package.json')))) {
    throw new WaitingError(`DeepSeek Harness has not created a profile at ${profile} yet; will try again later.`);
  }
  const app = await appInfo(flags.app || (await findApp()));
  const installed = await installedHarness(profile);
  let listed = false;
  try { listed = ((await readJson(path.join(profile, 'package.json'))).dsh?.profile?.bundles || []).includes(HARNESS); } catch { /* unreadable: reinstall */ }
  const have = installed && listed ? installed.version : null;

  const tenantFile = flags.config ? path.resolve(flags.config) : path.join(profile, 'origo-tenant.json');
  const tenant = (await exists(tenantFile)) ? await readJson(tenantFile).catch(() => ({})) : {};
  const feed = flags.registry || feedFor(tenant, manifest);
  const channel = flags.channel || tenant.channel || (manifest && manifest.channel) || 'latest';

  const stateFile = path.join(profile, '.origo-sync.json');
  const state = (await exists(stateFile)) ? await readJson(stateFile).catch(() => ({})) : {};
  const saveState = (extra) => writeJson(stateFile, { ...state, ...extra });
  const appVersion = app?.version || null;
  const due = flags.now === true || !have || state.appVersion !== appVersion || !state.checkedAt || Date.now() - Date.parse(state.checkedAt) > FEED_CHECK_MS;

  if (feed && due) {
    try {
      const release = await registryRelease(feed, channel, appVersion);
      await saveState({ checkedAt: new Date().toISOString(), appVersion, release: release.version, notified: null });
      if (have && compareVersions(have, release.version) >= 0) {
        say(`Origo harness ${have} is installed; the newest release for DeepSeek Harness ${appVersion} is ${release.version}. Nothing to do.`);
        return;
      }
      say(have ? `Updating Origo harness ${have} -> ${release.version} from the feed.` : `Installing Origo harness ${release.version} from the feed.`);
      await install({ ...flags, bundle: undefined, registry: feed, channel }, { update: Boolean(have), release });
      return;
    } catch (error) {
      if (error instanceof NoCompatibleRelease) {
        await saveState({ checkedAt: new Date().toISOString(), appVersion });
        say(error.message);
        if (have && appVersion && !isCompatible(appVersion, installed.origo?.dshCompat) && state.notified !== appVersion) {
          await saveState({ checkedAt: new Date().toISOString(), appVersion, notified: appVersion });
          say(`NOTIFY: DeepSeek Harness ${appVersion} is newer than Grótta has been tested with. Grótta keeps working as it is and updates as soon as Origo releases a version for it.`);
        }
        return;
      }
      if (!(error instanceof UserError)) throw error;
      say(`${error.message.replace(/\.?$/, '.')} Using the release bundled with the installer instead.`);
    }
  } else if (feed) {
    say(`Origo harness ${have} is installed; the feed was checked at ${state.checkedAt}. Nothing to do.`);
    return;
  }

  // Offline (or no feed configured): the release bundled with the installer, if newer and compatible.
  if (!manifest) { say('No feed is reachable and no bundled release was given. Nothing to do.'); return; }
  if (have && compareVersions(have, manifest.version) >= 0) {
    say(`Origo harness ${have} is installed; the installer carries ${manifest.version}. Nothing to do.`);
    return;
  }
  if (appVersion && !isCompatible(appVersion, manifest.dshCompat)) {
    say(`The bundled Origo harness ${manifest.version} is not tested with DeepSeek Harness ${appVersion}; waiting for the feed.`);
    return;
  }
  say(have ? `Updating Origo harness ${have} -> ${manifest.version} from the installer.` : `Installing Origo harness ${manifest.version} from the installer.`);
  await install(flags, { update: Boolean(have) });
}

async function status(flags) {
  const profile = profileDir(flags);
  const app = await appInfo(flags.app || (await findApp()));
  const pkgFile = path.join(profile, 'node_modules', '@origo', 'harness', 'package.json');
  const installed = (await exists(pkgFile)) ? await readJson(pkgFile) : null;
  say(`DeepSeek Harness: ${app?.version ?? 'not found'}`);
  say(`Origo harness:    ${installed?.version ?? 'not installed'}`);
  if (installed && app?.version) say(`Compatible:       ${isCompatible(app.version, installed.origo?.dshCompat) ? 'yes' : 'NO, update the Origo harness or DeepSeek Harness'}`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === 'install') return install(flags);
  if (command === 'update') return install(flags, { update: true });
  if (command === 'sync') return sync(flags);
  if (command === 'status') return status(flags);
  throw new UserError(`Unknown command "${command}". Use install, update, sync or status.`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('install.mjs')) {
  main().catch((err) => {
    if (err instanceof WaitingError) { console.log(err.message); process.exit(3); }
    console.error(err instanceof UserError ? `\n${err.message}` : err);
    process.exit(1);
  });
}
