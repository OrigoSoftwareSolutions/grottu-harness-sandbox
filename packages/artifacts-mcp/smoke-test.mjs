// Smoke test: spawn the MCP server over stdio, exercise initialize/tools/list/tools/call.
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['artifacts-mcp/server/index.js'], {
  stdio: ['pipe', 'pipe', 'inherit'],
});

const pending = new Map();
let buf = '';
child.stdout.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const init = await rpc('initialize', {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'smoke', version: '0' },
});
check('initialize protocolVersion echo', init.result?.protocolVersion === '2025-03-26', init.result?.protocolVersion);
check('initialize serverInfo', init.result?.serverInfo?.name === 'artifacts');
check('initialize tools capability', !!init.result?.capabilities?.tools);
notify('notifications/initialized');

const tools = await rpc('tools/list');
const names = (tools.result?.tools || []).map((t) => t.name).sort().join(',');
check('tools/list has 4 tools', names === 'list,login,publish,share', names);
const schemasOk = (tools.result?.tools || []).every((t) => t.inputSchema?.type === 'object' && t.description);
check('tools have description + inputSchema', schemasOk);

const pub = await rpc('tools/call', { name: 'publish', arguments: { name: 'demo', path: 'aurora-test.html' } });
const pubText = pub.result?.content?.[0]?.text || '';
check('publish unconfigured = isError', pub.result?.isError === true);
check('publish unconfigured mentions config', /config/i.test(pubText), pubText.slice(0, 90));

const share = await rpc('tools/call', { name: 'share', arguments: { artifact_id: 'x', group_oid: 'y', role: 'viewer' } });
check('share unconfigured = isError', share.result?.isError === true);

const list = await rpc('tools/call', { name: 'list', arguments: {} });
check('list unconfigured = isError', list.result?.isError === true);

const login = await rpc('tools/call', { name: 'login', arguments: {} });
const loginText = login.result?.content?.[0]?.text || '';
check('login unconfigured = isError', login.result?.isError === true);
check('login mentions ENTRA_TENANT_ID', /ENTRA_TENANT_ID/.test(loginText), loginText.slice(0, 90));

const bad = await rpc('tools/call', { name: 'nope', arguments: {} });
check('unknown tool = JSON-RPC error', bad.error?.code === -32603, bad.error?.message);

const missing = await rpc('resources/list');
check('unknown method = -32601', missing.error?.code === -32601);

const pubFile = await rpc('tools/call', { name: 'publish', arguments: { name: 'demo', path: '/nonexistent/does-not-exist.html' } });
check('publish missing-file guard still hits config check first', pubFile.result?.isError === true);

child.stdin.end();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
