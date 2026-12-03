#!/usr/bin/env node
// CI only: create the DeepSeek Harness profile a first launch would create, so the installers can be
// verified on a build machine where the app is installed but cannot be opened (no desktop session).
// The shape is copied from a profile DeepSeek Harness 0.2.2-rc.5 created; the verify jobs print the
// real app's layout next to it so a change in DeepSeek's layout shows up in the logs.
import { mkdir, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = process.argv[2] || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
try { await access(path.join(dir, 'package.json')); console.log(`profile exists: ${dir}`); process.exit(0); } catch { /* create it */ }
await mkdir(dir, { recursive: true });
await writeFile(path.join(dir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-desktop', private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  dependencies: {},
}, null, 2) + '\n');
await writeFile(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');
await writeFile(path.join(dir, 'cordis.yml'), '# dsh profile root\n[]\n');
await writeFile(path.join(dir, 'cordis.patch.yml'), '# Your patch layer for this dsh profile\n');
console.log(`profile created: ${dir}`);
