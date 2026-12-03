#!/usr/bin/env node
// CI only: assert that an installer brought a DeepSeek Harness profile to the payload's release.
//   node check-profile.mjs <payload dir> [profile dir] [expect tenant: yes|no]
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const [payload, profileArg, expectTenant = 'no'] = process.argv.slice(2);
const profile = profileArg || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
const manifest = await json(path.join(payload, 'manifest.json'));
const problems = [];
const check = (ok, what) => { console.log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) problems.push(what); };

const pkg = await json(path.join(profile, 'package.json'));
check(pkg.dsh?.profile?.bundles?.includes('@origo/harness'), 'profile lists the @origo/harness bundle');
check(pkg.dsh?.profile?.bundles?.includes('@deepseek-ai/dsh-base'), 'stock bundles kept');
for (const name of Object.keys(manifest.packages)) {
  let v = null;
  try { v = (await json(path.join(profile, 'node_modules', ...name.split('/'), 'package.json'))).version; } catch { /* missing */ }
  check(v !== null, `${name} installed (${v ?? 'missing'})`);
}
const harness = await json(path.join(profile, 'node_modules', '@origo', 'harness', 'package.json')).catch(() => ({}));
check(harness.version === manifest.version, `installed harness ${harness.version} = payload ${manifest.version}`);
const ws = await readFile(path.join(profile, 'pnpm-workspace.yaml'), 'utf8');
check(/^nodeLinker: hoisted$/m.test(ws), 'flat node_modules (artifacts MCP server path)');
const hasSharing = await readFile(path.join(profile, 'artifact-sharing.json'), 'utf8').then(() => true, () => false);
check(expectTenant === 'yes' ? hasSharing : !hasSharing, expectTenant === 'yes' ? 'tenant config pre-filled the artifact settings' : 'no artifact settings without a tenant config');
if (problems.length) { console.error(`\n${problems.length} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
