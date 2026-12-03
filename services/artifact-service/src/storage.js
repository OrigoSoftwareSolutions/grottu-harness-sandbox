// Storage adapters. One interface, two implementations:
//   createAzureBlobStorage  production: Azure Blob Storage over REST, authenticated
//                           with the VM's managed identity (no keys or SAS tokens)
//   createFsStorage         local development and tests
//
// Interface (keys look like "a1b2.../meta.json", forward slashes, no leading slash):
//   get(key)                        -> { data: Buffer, etag } | null
//   put(key, data, { ifMatch?, ifNoneMatch? })   -> { etag }   throws ConflictError on precondition failure
//   listFolders()                   -> string[] top-level folder names
//   deletePrefix(prefix)            -> void

import { mkdir, readFile, writeFile, readdir, rm, rename } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

export class ConflictError extends Error {
  constructor(message = 'precondition failed') { super(message); this.status = 409; }
}

const SAFE_KEY = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9._-]+)*$/;
export function assertSafeKey(key) {
  if (typeof key !== 'string' || key.length > 300 || !SAFE_KEY.test(key) || key.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error(`unsafe storage key`);
  }
}

// ---------------------------------------------------------------- filesystem

export function createFsStorage(root) {
  const base = path.resolve(root);
  const locks = new Map();
  const etagOf = (buf) => `"${createHash('sha256').update(buf).digest('hex').slice(0, 32)}"`;
  const full = (key) => {
    assertSafeKey(key);
    const p = path.resolve(base, key);
    if (!p.startsWith(base + path.sep)) throw new Error('unsafe storage key');
    return p;
  };
  // Serialise writers per key so ifMatch / ifNoneMatch behave like blob preconditions.
  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    const queued = prev.then(() => next);
    locks.set(key, queued);
    await prev;
    try { return await fn(); } finally { release(); if (locks.get(key) === queued) locks.delete(key); }
  }

  return {
    async get(key) {
      try {
        const data = await readFile(full(key));
        return { data, etag: etagOf(data) };
      } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async put(key, data, { ifMatch, ifNoneMatch } = {}) {
      const p = full(key);
      return withLock(key, async () => {
        let current = null;
        try { current = await readFile(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (ifNoneMatch === '*' && current) throw new ConflictError('already exists');
        if (ifMatch && (!current || etagOf(current) !== ifMatch)) throw new ConflictError('etag mismatch');
        await mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
        const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
        await writeFile(tmp, data, { mode: 0o600 });
        await rename(tmp, p);
        return { etag: etagOf(data) };
      });
    },
    async listFolders() {
      try {
        const ents = await readdir(base, { withFileTypes: true });
        return ents.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    },
    async deletePrefix(prefix) {
      assertSafeKey(prefix.replace(/\/$/, ''));
      await rm(full(prefix.replace(/\/$/, '')), { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- Azure Blob

const MSI_URL = 'http://169.254.169.254/metadata/identity/oauth2/token';
const API_VERSION = '2023-11-03';

// Managed-identity token provider for storage. `clientId` selects a
// user-assigned identity when the VM has more than one.
// On App Service and Container Apps the identity endpoint is given in IDENTITY_ENDPOINT /
// IDENTITY_HEADER instead of the VM metadata address.
export function createManagedIdentityTokenProvider({ clientId, fetchImpl = fetch, now = Date.now, env = process.env } = {}) {
  let cached = null;
  const hosted = env.IDENTITY_ENDPOINT && env.IDENTITY_HEADER;
  return async function getToken() {
    if (cached && cached.expiresAt - 5 * 60 * 1000 > now()) return cached.token;
    const q = new URLSearchParams({ 'api-version': hosted ? '2019-08-01' : '2018-02-01', resource: 'https://storage.azure.com/' });
    if (clientId) q.set('client_id', clientId);
    const res = hosted
      ? await fetchImpl(`${env.IDENTITY_ENDPOINT}?${q}`, { headers: { 'X-IDENTITY-HEADER': env.IDENTITY_HEADER } })
      : await fetchImpl(`${MSI_URL}?${q}`, { headers: { Metadata: 'true' } });
    if (!res.ok) throw new Error(`managed identity token HTTP ${res.status}`);
    const body = await res.json();
    cached = { token: body.access_token, expiresAt: Number(body.expires_on) * 1000 };
    return cached.token;
  };
}

const xmlUnescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function parseFolderListing(xml) {
  const prefixes = [];
  for (const m of xml.matchAll(/<BlobPrefix>\s*<Name>([\s\S]*?)<\/Name>\s*<\/BlobPrefix>/g)) {
    prefixes.push(xmlUnescape(m[1]).replace(/\/$/, ''));
  }
  const next = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml);
  return { prefixes, next: next ? xmlUnescape(next[1]) : null };
}

export function parseBlobNames(xml) {
  const names = [];
  for (const m of xml.matchAll(/<Blob>\s*<Name>([\s\S]*?)<\/Name>/g)) names.push(xmlUnescape(m[1]));
  const next = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml);
  return { names, next: next ? xmlUnescape(next[1]) : null };
}

export function createAzureBlobStorage({ account, container, getToken, endpoint, fetchImpl = fetch }) {
  if (!/^[a-z0-9]{3,24}$/.test(account || '')) throw new Error('invalid storage account name');
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(container || '')) throw new Error('invalid container name');
  const origin = endpoint || `https://${account}.blob.core.windows.net`;
  const urlFor = (key) => { assertSafeKey(key); return `${origin}/${container}/${key.split('/').map(encodeURIComponent).join('/')}`; };

  async function call(url, { method = 'GET', headers = {}, body } = {}) {
    const token = await getToken();
    return fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'x-ms-version': API_VERSION, ...headers },
      body,
    });
  }

  async function listPaged(extra, parse) {
    const out = [];
    let marker = null;
    do {
      const q = new URLSearchParams({ restype: 'container', comp: 'list', ...extra });
      if (marker) q.set('marker', marker);
      const res = await call(`${origin}/${container}?${q}`);
      if (!res.ok) throw new Error(`blob list HTTP ${res.status}`);
      const parsed = parse(await res.text());
      out.push(...(parsed.prefixes || parsed.names));
      marker = parsed.next;
    } while (marker);
    return out;
  }

  return {
    async get(key) {
      const res = await call(urlFor(key));
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`blob get HTTP ${res.status}`);
      return { data: Buffer.from(await res.arrayBuffer()), etag: res.headers.get('etag') };
    },
    async put(key, data, { ifMatch, ifNoneMatch } = {}) {
      const headers = { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'application/octet-stream' };
      if (ifMatch) headers['If-Match'] = ifMatch;
      if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
      const res = await call(urlFor(key), { method: 'PUT', headers, body: data });
      if (res.status === 412 || res.status === 409) throw new ConflictError();
      if (!res.ok) throw new Error(`blob put HTTP ${res.status}`);
      return { etag: res.headers.get('etag') };
    },
    async listFolders() {
      return listPaged({ delimiter: '/' }, parseFolderListing);
    },
    async deletePrefix(prefix) {
      const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
      assertSafeKey(p.slice(0, -1));
      const names = await listPaged({ prefix: p }, parseBlobNames);
      for (const name of names) {
        const res = await call(urlFor(name), { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`blob delete HTTP ${res.status}`);
      }
    },
  };
}
