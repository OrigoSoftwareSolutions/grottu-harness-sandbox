#!/usr/bin/env node
// DEVELOPMENT ONLY. A local stand-in for Entra ID and blob storage so the whole
// system can be exercised before the real tenant and storage account exist.
//
// What is real:   the service code, the token verification, the access rules.
// What is faked:  the token issuer (a local key signs tokens for made-up people)
//                 and storage (a folder on disk).
//
// It is a separate entry point so the production server (server.js) contains
// none of this code. It only ever listens on loopback.

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSign, generateKeyPairSync, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createVerifier } from './auth.js';
import { createApp } from './app.js';
import { createFsStorage } from './storage.js';

export const DEV_TENANT = '00000000-0000-4000-8000-00000000d3a0';
export const DEV_API = '00000000-0000-4000-8000-00000000d3a1';

export const DEV_USERS = [
  { oid: '10000000-0000-4000-8000-000000000001', name: 'Alice Hardware', upn: 'alice@dev.local', publisher: true },
  { oid: '10000000-0000-4000-8000-000000000002', name: 'Bob Hardware', upn: 'bob@dev.local', publisher: false },
  { oid: '10000000-0000-4000-8000-000000000003', name: 'Carol DevOps', upn: 'carol@dev.local', publisher: true },
  { oid: '10000000-0000-4000-8000-000000000004', name: 'Dave DevOps', upn: 'dave@dev.local', publisher: false },
];
export const DEV_GROUPS = [
  { oid: '20000000-0000-4000-8000-000000000001', name: 'Hardware department', members: [DEV_USERS[0].oid, DEV_USERS[1].oid] },
  { oid: '20000000-0000-4000-8000-000000000002', name: 'DevOps department', members: [DEV_USERS[2].oid, DEV_USERS[3].oid] },
];

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

export function createDevIssuer(privateKey) {
  const publicKey = createPublicKey(privateKey);
  const config = {
    tenantId: DEV_TENANT,
    audiences: [DEV_API, `api://${DEV_API}`],
    requiredScope: 'artifacts.access',
    publisherRole: 'Artifact.Publisher',
    rateLimitPerMinute: 300,
  };
  function mint(user, { ttlSeconds = 3600 } = {}) {
    const u = DEV_USERS.find((x) => x.oid === user || x.upn === user || x.name.toLowerCase().startsWith(String(user).toLowerCase()));
    if (!u) return null;
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'dev-key' });
    const body = b64({
      iss: `https://login.microsoftonline.com/${DEV_TENANT}/v2.0`, tid: DEV_TENANT, aud: DEV_API, ver: '2.0',
      scp: 'artifacts.access', iat: now, nbf: now, exp: now + ttlSeconds,
      oid: u.oid, name: u.name, preferred_username: u.upn,
      roles: u.publisher ? ['Artifact.Publisher'] : [],
      groups: DEV_GROUPS.filter((g) => g.members.includes(u.oid)).map((g) => g.oid),
    });
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey).toString('base64url');
    return { access_token: `${head}.${body}.${sig}`, expires_in: ttlSeconds, user: { oid: u.oid, name: u.name, upn: u.upn } };
  }
  const verifyToken = createVerifier({ config, resolveKey: async (kid) => { if (kid !== 'dev-key') throw new Error('unknown'); return publicKey; } });
  return { config, mint, verifyToken };
}

export function loadOrCreateKey(file) {
  if (existsSync(file)) return createPrivateKey(readFileSync(file));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return privateKey;
}

// Directory search for the people picker: what Microsoft Graph will provide later.
export function searchDirectory(q) {
  const n = String(q || '').trim().toLowerCase();
  const hit = (s) => !n || s.toLowerCase().includes(n);
  return [
    ...DEV_USERS.filter((u) => hit(u.name) || hit(u.upn)).map((u) => ({ type: 'user', id: u.oid, name: u.name, upn: u.upn })),
    ...DEV_GROUPS.filter((g) => hit(g.name)).map((g) => ({ type: 'group', id: g.oid, name: g.name })),
  ];
}

export async function startDevServer({ port = 0, dataDir } = {}) {
  dataDir = dataDir || path.join(os.homedir(), '.dsh', 'artifact-service-dev');
  mkdirSync(path.join(dataDir, 'blobs'), { recursive: true, mode: 0o700 });
  const issuer = createDevIssuer(loadOrCreateKey(path.join(dataDir, 'dev-key.pem')));
  const storage = createFsStorage(path.join(dataDir, 'blobs'));
  const audit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
  const app = createApp({ storage, verifyToken: issuer.verifyToken, config: issuer.config, audit });

  const json = (res, status, body) => { const p = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(p) }); res.end(p); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/dev/')) {
      // Dev endpoints refuse browsers outright, same as the real API.
      if (req.headers.origin) return json(res, 403, { error: 'browser cross-origin requests are not accepted' });
      if (req.method === 'GET' && url.pathname === '/dev/users') return json(res, 200, { users: DEV_USERS.map(({ oid, name, upn, publisher }) => ({ oid, name, upn, publisher })) });
      if (req.method === 'GET' && url.pathname === '/dev/directory') return json(res, 200, { results: searchDirectory(url.searchParams.get('q')) });
      if (req.method === 'POST' && url.pathname === '/dev/token') {
        const chunks = []; for await (const c of req) chunks.push(c);
        let who; try { who = JSON.parse(Buffer.concat(chunks).toString('utf8')).user; } catch { return json(res, 400, { error: 'body must be {"user": ...}' }); }
        const t = issuer.mint(who);
        return t ? json(res, 200, t) : json(res, 404, { error: 'no such dev user' });
      }
      return json(res, 404, { error: 'not found' });
    }
    app(req, res);
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r)); // loopback only, not configurable
  return { server, url: `http://127.0.0.1:${server.address().port}`, issuer, storage, dataDir, close: () => new Promise((r) => server.close(r)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  const s = await startDevServer({ port, dataDir: process.env.DEV_DATA_DIR });
  process.stderr.write([
    '',
    '  DEVELOPMENT SERVER. Not secure. Anyone on this machine can mint a token.',
    `  Listening on ${s.url}  (loopback only)`,
    `  Data in ${s.dataDir}`,
    '  Dev people: ' + DEV_USERS.map((u) => u.upn).join(', '),
    '',
  ].join('\n'));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => s.close().then(() => process.exit(0)));
}
