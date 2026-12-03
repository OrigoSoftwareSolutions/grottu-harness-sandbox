#!/usr/bin/env node
// Builds the payload both platform installers carry: every Origo package pre-packed (file names
// carry a content hash), the installer logic (install.mjs) and a manifest. The installers then run
//   <DeepSeek Harness's Node> payload/install.mjs sync --bundle payload
// for each user, so the first install needs neither the internet nor the package feed.
//
//   node installers/build-payload.mjs [--out <dir>] [--feed <url>] [--channel latest] [--pnpm <pnpm.mjs or pnpm>]
//
// --feed is where installed machines look for later updates (default: $ORIGO_FEED_URL).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = ['harness', 'artifact-bridge', 'artifacts-mcp', 'compaction-no-switch', 'grotta-brand', 'setup'];

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf('--' + name); return i === -1 ? fallback : args[i + 1]; };
const out = path.resolve(flag('out', path.join(root, 'installers', 'dist', 'payload')));
const feed = flag('feed', process.env.ORIGO_FEED_URL || '');
const channel = flag('channel', 'latest');
const pnpm = flag('pnpm', 'pnpm');

function runPnpm(cwd, pnpmArgs) {
  // A path to pnpm.mjs (e.g. DeepSeek Harness's bundled pnpm) runs under this Node; otherwise use the command.
  if (pnpm.endsWith('.mjs') || pnpm.endsWith('.cjs')) execFileSync(process.execPath, [pnpm, ...pnpmArgs], { cwd, stdio: 'inherit' });
  else execFileSync(pnpm, pnpmArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

const harness = JSON.parse(await readFile(path.join(root, 'packages', 'harness', 'package.json'), 'utf8'));
await rm(out, { recursive: true, force: true });
const staging = path.join(out, 'staging');
const pkgDir = path.join(out, 'packages');
await mkdir(staging, { recursive: true });
await mkdir(pkgDir, { recursive: true });

for (const name of PACKAGES) runPnpm(path.join(root, 'packages', name), ['pack', '--pack-destination', staging]);

const packages = {};
for (const file of await readdir(staging)) {
  const m = /^origo-(.+?)-(\d+\.\d+\.\d+[^]*?)\.tgz$/.exec(file);
  if (!m || !PACKAGES.includes(m[1])) continue;
  const hash = createHash('sha256').update(await readFile(path.join(staging, file))).digest('hex').slice(0, 12);
  const named = `origo-${m[1]}-${m[2]}-${hash}.tgz`;
  await rename(path.join(staging, file), path.join(pkgDir, named));
  packages[`@origo/${m[1]}`] = named;
}
await rm(staging, { recursive: true, force: true });
const missing = PACKAGES.filter((n) => !packages[`@origo/${n}`]);
if (missing.length) throw new Error('pnpm pack produced no file for: ' + missing.join(', '));

await copyFile(path.join(root, 'packages', 'installer', 'install.mjs'), path.join(out, 'install.mjs'));
const manifest = {
  name: 'origo-harness',
  version: harness.version,
  dshCompat: harness.origo?.dshCompat,
  feed,
  channel,
  builtAt: new Date().toISOString(),
  packages,
};
await writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Payload ${manifest.version} written to ${out}`);
for (const [name, file] of Object.entries(packages)) console.log(`  ${name.padEnd(28)} ${file}`);
