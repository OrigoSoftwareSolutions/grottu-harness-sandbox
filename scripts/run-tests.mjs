#!/usr/bin/env node
// Runs every package's tests with node --test, one group per package, and says plainly which
// group failed and how. Some artifact-bridge and brand tests load the installed DeepSeek Harness
// app or need React/jsdom (REACT_DIR); they only run with --all, on a Mac with the app installed.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const all = process.argv.includes('--all');
const needsApp = new Set(['artifact-bridge/test/host.test.mjs', 'artifact-bridge/test/render.test.mjs', 'artifact-bridge/test/share-ui.test.mjs', 'grotta-brand/test/render.test.mjs']);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];

for (const group of ['packages', 'services']) {
  for (const name of readdirSync(path.join(root, group)).sort()) {
    const dir = path.join(root, group, name, 'test');
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).filter((f) => all || !needsApp.has(`${name}/test/${f}`));
    if (!files.length) continue;
    const label = `${group}/${name}`;
    console.log(`\n== ${label} (${files.join(', ')})`);
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files.map((f) => path.join('test', f))], { cwd: path.join(root, group, name), stdio: 'inherit' });
    const code = run.status === null ? `signal ${run.signal}` : run.status;
    if (run.error) console.log(`!! ${label}: could not start node --test: ${run.error.message}`);
    console.log(`== ${label}: ${code === 0 ? 'passed' : 'FAILED (exit ' + code + ')'}`);
    results.push({ label, ok: code === 0, code });
  }
}

console.log('\nSummary (node ' + process.version + '):');
for (const r of results) console.log(`  ${r.ok ? 'ok    ' : 'FAILED'} ${r.label}${r.ok ? '' : ' (exit ' + r.code + ')'}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
