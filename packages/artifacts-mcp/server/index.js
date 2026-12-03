#!/usr/bin/env node
// Artifacts MCP server: publish HTML artifacts to the organisation's artifact service.
// Speaks MCP over stdio (newline-delimited JSON-RPC 2.0). No dependencies beyond
// @origo/artifact-bridge, whose sharing client it reuses, so the agent and the
// Artifact tab share one configuration, one sign-in and one service protocol.
//
// Configuration: artifact-sharing.json in the DSH profile folder (written by the
// Origo installer from the tenant config). The server runs with the profile folder
// as its working directory, so that file is found without any absolute path.
// Tokens: artifact-sharing.tokens.json next to it (mode 0600), shared with the Artifact tab.

import { createInterface } from 'node:readline';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

// Point the bridge's settings lookup at the profile folder before importing it.
if (!process.env.DSH_PROFILE_DIR) {
  try { await access(path.join(process.cwd(), 'artifact-sharing.json')); process.env.DSH_PROFILE_DIR = process.cwd(); } catch { /* fall back to ~/.dsh/profiles/desktop */ }
}

const { loadSettings, SettingsError } = await import('@origo/artifact-bridge/sharing/settings.js');
const { createServiceClient, ServiceError } = await import('@origo/artifact-bridge/sharing/client.js');
const { NotSignedInError } = await import('@origo/artifact-bridge/sharing/entra.js');
const { backendFor } = await import('@origo/artifact-bridge/commands.js');

const PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const FALLBACK_PROTOCOL = '2025-06-18';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const log = (...a) => process.stderr.write(`[artifacts-mcp] ${a.join(' ')}\n`);

// ---------------------------------------------------------------- backend

async function backend() {
  const config = await loadSettings();
  const { getToken } = backendFor(config);
  return { config, getToken, client: createServiceClient({ baseUrl: config.url, getToken }) };
}

function describeError(err) {
  if (err instanceof SettingsError) return `Artifact sharing is not set up on this machine: ${err.message.replace(/\.?$/, '.')} Ask your administrator to run the Origo installer with your organisation's config.`;
  if (err instanceof NotSignedInError) return `${err.message} (Call the login tool to check progress.)`;
  if (err instanceof ServiceError) return `Artifact service error: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------- MCP tools

const TOOLS = [
  {
    name: 'login',
    description:
      'Sign in to Microsoft Entra ID for artifact publishing, or report who is signed in. ' +
      'If not signed in, returns a URL and a one-time code the user must enter in a browser; sign-in then completes in the background. ' +
      'No password is ever typed here.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'publish',
    description:
      'Publish a local HTML file as an artifact on the organisation\'s artifact service. Defaults to private (visible to the author only). ' +
      'scope "org" makes it visible to everyone assigned to the artifact app; groups grants access to specific Entra group object ids. ' +
      'The service refuses files that appear to contain secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name of the artifact.' },
        path: { type: 'string', description: 'Path to the local HTML file to publish.' },
        scope: { type: 'string', enum: ['private', 'org'], description: 'Visibility, default "private".' },
        groups: {
          type: 'array',
          description: 'Optional: Entra group object ids and the role each gets.',
          items: {
            type: 'object',
            properties: {
              oid: { type: 'string', description: 'Entra group object id (not the display name).' },
              role: { type: 'string', enum: ['viewer', 'editor'] },
            },
            required: ['oid', 'role'],
            additionalProperties: false,
          },
        },
      },
      required: ['name', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'share',
    description: 'Grant an Entra group (by object id) access to an artifact you own. Replaces that group\'s existing role, if any.',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_id: { type: 'string', description: 'Artifact id returned by publish or list.' },
        group_oid: { type: 'string', description: 'Entra group object id.' },
        role: { type: 'string', enum: ['viewer', 'editor'] },
      },
      required: ['artifact_id', 'group_oid', 'role'],
      additionalProperties: false,
    },
  },
  {
    name: 'list',
    description: 'List artifacts visible to the signed-in user, with ids, names, owner, scope and the user\'s role.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const jsonResult = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });

function groupEntries(groups = []) {
  for (const g of groups) if (!GUID.test(g.oid || '')) throw new Error(`"${g.oid}" is not an Entra group object id (a GUID).`);
  return groups.map((g) => ({ type: 'group', id: g.oid.toLowerCase(), role: g.role }));
}

async function toolLogin() {
  try {
    const { config, getToken } = await backend();
    if (config.mode === 'dev') return jsonResult(`Using the development artifact server as "${config.user}"; no sign-in needed.`);
    await getToken();
    const who = getToken.identity?.() || (await getToken.loadIdentity?.());
    return jsonResult(`Signed in${who?.name ? ` as ${who.name}` : ''}. Tokens are cached and refresh silently.`);
  } catch (err) {
    if (err instanceof NotSignedInError) {
      return jsonResult({ status: 'pending', message: `${err.message} Sign-in completes in the background; call login again to confirm.` });
    }
    return errorResult(describeError(err));
  }
}

async function toolPublish(args) {
  let content;
  try { content = await readFile(path.resolve(args.path), 'utf8'); } catch (err) { return errorResult(`Cannot read ${args.path}: ${err.message}`); }
  try {
    const { client } = await backend();
    const acl = groupEntries(args.groups);
    const result = await client.publish({ name: args.name, content, scope: args.scope || 'private', ...(acl.length ? { acl } : {}) });
    return jsonResult({ published: true, artifact: result });
  } catch (err) {
    return errorResult(`Publish failed. ${describeError(err)}`);
  }
}

async function toolShare(args) {
  try {
    const { client } = await backend();
    const [entry] = groupEntries([{ oid: args.group_oid, role: args.role }]);
    const current = await client.get(args.artifact_id);
    if (!Array.isArray(current.acl)) return errorResult('Only an owner of this artifact can change who has access.');
    const acl = current.acl.filter((e) => !(e.type === 'group' && String(e.id).toLowerCase() === entry.id)).concat(entry);
    const result = await client.setAccess(args.artifact_id, { acl });
    return jsonResult({ shared: true, artifact: result });
  } catch (err) {
    return errorResult(`Share failed. ${describeError(err)}`);
  }
}

async function toolList() {
  try {
    const { client } = await backend();
    return jsonResult(await client.list());
  } catch (err) {
    return errorResult(`List failed. ${describeError(err)}`);
  }
}

async function callTool(name, args) {
  if (name === 'login') return toolLogin();
  if (name === 'publish') return toolPublish(args || {});
  if (name === 'share') return toolShare(args || {});
  if (name === 'list') return toolList();
  throw new Error(`Unknown tool: ${name}`);
}

// ---------------------------------------------------------------- JSON-RPC loop

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(req) {
  const { id, method, params } = req;
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.has(requested) ? requested : FALLBACK_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'artifacts', version: '0.2.0' },
        },
      });
      return;
    }
    if (method === 'ping') { if (isRequest) send({ jsonrpc: '2.0', id, result: {} }); return; }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
    if (method === 'tools/call') { send({ jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments) }); return; }
    if (method?.startsWith('notifications/')) return;
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    log(`error handling ${method}:`, err.stack || err.message);
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch (err) { log(`invalid JSON on stdin: ${err.message}`); return; }
  handle(msg);
});
rl.on('close', () => process.exit(0));
log('ready', `profile=${process.env.DSH_PROFILE_DIR || '<default>'}`);
