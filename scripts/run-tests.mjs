#!/usr/bin/env node
// Runs every package's tests with node --test.
// Some artifact-bridge tests load the installed DeepSeek Harness app or need React/jsdom
// (REACT_DIR); they only run with --all, on a Mac with the app installed.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const all = process.argv.includes('--all');
const needsApp = new Set(['artifact-bridge/test/host.test.mjs', 'artifact-bridge/test/render.test.mjs', 'artifact-bridge/test/share-ui.test.mjs', 'grotta-brand/test/render.test.mjs']);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
let failed = 0;

for (const group of ['packages', 'services']) {
  for (const name of readdirSync(path.join(root, group))) {
    const dir = path.join(root, group, name, 'test');
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).filter((f) => all || !needsApp.has(`${name}/test/${f}`));
    if (!files.length) continue;
    console.log(`\n== ${group}/${name}`);
    try {
      execFileSync(process.execPath, ['--test', ...files.map((f) => path.join('test', f))], { cwd: path.join(root, group, name), stdio: 'inherit' });
    } catch { failed++; }
  }
}
process.exit(failed ? 1 : 0);
