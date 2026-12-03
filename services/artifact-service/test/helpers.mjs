import { generateKeyPairSync, createSign, createHmac } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createVerifier } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { createFsStorage } from '../src/storage.js';

export const TENANT = '11111111-1111-1111-1111-111111111111';
export const API = '22222222-2222-2222-2222-222222222222';
export const config = {
  tenantId: TENANT, audiences: [API, `api://${API}`], requiredScope: 'artifacts.access',
  publisherRole: 'Artifact.Publisher', rateLimitPerMinute: 300,
};
export const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const other = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

export function sign(claims, { key = privateKey, header = {}, alg = 'RS256' } = {}) {
  const h = b64({ alg, typ: 'JWT', kid: 'k1', ...header });
  const now = Math.floor(Date.now() / 1000);
  const p = b64({
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, aud: API, ver: '2.0',
    scp: 'artifacts.access', iat: now, nbf: now, exp: now + 3600, ...claims,
  });
  if (alg === 'none') return `${h}.${p}.`;
  if (alg === 'HS256') return `${h}.${p}.${createHmac('sha256', 'x').update(`${h}.${p}`).digest('base64url')}`;
  const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key).toString('base64url');
  return `${h}.${p}.${s}`;
}

export const A = '00000000-0000-0000-0000-00000000000a';
export const B = '00000000-0000-0000-0000-00000000000b';
export const C = '00000000-0000-0000-0000-00000000000c';
export const G1 = '99999999-9999-9999-9999-999999999991';
export const tokenFor = (oid, extra = {}) => sign({ oid, name: `user ${oid.slice(-1)}`, preferred_username: `${oid.slice(-1)}@corp.example`, ...extra });
export const publisher = (oid, extra = {}) => tokenFor(oid, { roles: ['Artifact.Publisher'], ...extra });

export const verifier = () => createVerifier({ config, resolveKey: async (kid) => { if (kid !== 'k1') throw new Error('unknown'); return publicKey; } });

export async function startServer(opts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'artsvc-'));
  const storage = opts.storage || createFsStorage(dir);
  const events = [];
  const app = createApp({ storage, verifyToken: verifier(), config: { ...config, ...(opts.config || {}) }, audit: (e) => events.push(e) });
  const server = http.createServer((q, r) => { app(q, r); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, p, { token, body, headers = {}, raw } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }
  return { base, call, events, dir, storage, close: async () => { server.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } };
}
