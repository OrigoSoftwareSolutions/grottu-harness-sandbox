// The artifact service: HTTP handler, access rules, and storage layout.
//
// Storage layout, one folder per artifact:
//   <id>/meta.json                 owner, name, scope, ACL, version list
//   <id>/v0001-<rand>/index.html   legacy single-file version
//   <id>/v0002-<rand>/<path>       one blob per folder file, including index.html
// A new version never overwrites an old one.
//
// Ids are 96 random bits, so they cannot be guessed, but knowing an id grants
// nothing: every request is checked against the ACL in meta.json.

import { randomBytes, createHash } from 'node:crypto';
import { AuthError, bearerFrom, isGuid } from './auth.js';
import { ConflictError } from './storage.js';

export const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const MAX_BUNDLE_FILES = 128;
const MAX_RELATIVE_PATH = 200;
// Base64 expands the decoded bytes, with up to one padding round per file.
// Leave room for the path strings, JSON framing and ACL.
const MAX_BODY_BYTES = 4 * Math.ceil(MAX_CONTENT_BYTES / 3) + 4 * MAX_BUNDLE_FILES + 64 * 1024;
const MAX_ACL = 100;
const ID_RE = /^a[A-Za-z0-9_-]{16}$/;
const RANK = { viewer: 1, editor: 2, owner: 3 };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const notFound = () => new HttpError(404, 'not found');

// ---------------------------------------------------------------- secret scan
// Runs on the server and cannot be switched off by the caller.

const SECRET_PATTERNS = [
  ['private key block', /-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----/],
  ['AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{30,}\b/],
  ['sk-style API key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['JWT or bearer token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['Azure storage key or connection string', /AccountKey=[A-Za-z0-9+/=]{40,}|SharedAccessSignature=|[?&]sig=[A-Za-z0-9%+/=]{30,}/],
  ['password or secret assignment', /\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|token)\b["']?\s*[:=]\s*["']?[^\s"'<>;,{}()$]{8,}/i],
  ['URL with embedded credentials', /\bhttps?:\/\/[^/\s:@]+:[^/\s:@]{3,}@/i],
];

export function scanForSecrets(text, limit = Infinity) {
  const hits = [];
  for (let start = 0, n = 1; start < text.length; n++) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    if (end > start) {
      const line = text.slice(start, end);
      for (const [label, re] of SECRET_PATTERNS) {
        if (re.test(line)) hits.push(`line ${n}: ${label}`);
        if (hits.length >= limit) return hits;
      }
    }
    start = end + 1;
  }
  return hits;
}

function requireNoSecrets(text) {
  const hits = scanForSecrets(text, 5);
  if (hits.length) throw new HttpError(422, `content looks like it contains secrets (${hits.join('; ')}); remove them and publish again`);
}

// ---------------------------------------------------------------- access rules

export function roleFor(meta, principal) {
  if (meta.owner.oid === principal.oid) return 'owner';
  let best = 0;
  const bump = (role) => { best = Math.max(best, RANK[role] || 0); };
  if (meta.scope === 'org') bump('viewer');
  for (const e of meta.acl) {
    if (e.type === 'user' && e.id === principal.oid) bump(e.role);
    if (e.type === 'group' && e.role !== 'owner' && !principal.groupsOverage && principal.groups.includes(e.id)) bump(e.role);
  }
  return Object.keys(RANK).find((k) => RANK[k] === best) || null;
}
const atLeast = (role, need) => (RANK[role] || 0) >= RANK[need];

function validateAcl(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_ACL) throw new HttpError(400, `acl must be an array of at most ${MAX_ACL} entries`);
  const seen = new Map();
  for (const e of input) {
    if (!e || typeof e !== 'object' || !['user', 'group'].includes(e.type) || !isGuid(e.id) || !['viewer', 'editor', 'owner'].includes(e.role) || (e.role === 'owner' && e.type !== 'user')) {
      throw new HttpError(400, 'acl entries need a user or group GUID and a viewer or editor role; owner is allowed for individual users only');
    }
    const k = `${e.type}:${e.id.toLowerCase()}`;
    // If the same principal appears twice keep the higher role.
    const prev = seen.get(k);
    if (!prev || RANK[e.role] > RANK[prev.role]) seen.set(k, { type: e.type, id: e.id.toLowerCase(), role: e.role });
  }
  return [...seen.values()];
}

function validateScope(s) {
  if (s === undefined) return 'private';
  if (s !== 'private' && s !== 'org') throw new HttpError(400, 'scope must be "private" or "org"');
  return s;
}

function validateName(n) {
  if (typeof n !== 'string' || !n.trim() || n.length > 120 || /[\u0000-\u001f\u007f]/.test(n)) {
    throw new HttpError(400, 'name must be 1-120 characters with no control characters');
  }
  return n.trim();
}

function validateContent(c) {
  if (typeof c !== 'string' || !c.length) throw new HttpError(400, 'content must be a non-empty string of HTML');
  const buf = Buffer.from(c, 'utf8');
  if (buf.length > MAX_CONTENT_BYTES) throw new HttpError(413, `content exceeds ${MAX_CONTENT_BYTES} bytes`);
  if (buf.includes(0)) throw new HttpError(400, 'content must be text');
  requireNoSecrets(c);
  return buf;
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fileOrder = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const bundleSha256 = (files) => sha256(JSON.stringify(files));

function validateRelativePath(value) {
  if (typeof value !== 'string' || value.length > MAX_RELATIVE_PATH) {
    throw new HttpError(400, 'relative file paths must be at most 200 characters');
  }
  const segments = value.split('/');
  if (segments.some((part) => !/^[A-Za-z0-9_-]/.test(part) || /[^A-Za-z0-9._-]/.test(part) ||
      part.endsWith('.') || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) {
    throw new HttpError(400, 'invalid relative file path');
  }
  return segments;
}

function validateBundle(input) {
  if (!Array.isArray(input) || input.length === 0) throw new HttpError(400, 'files must be a non-empty array');
  if (input.length > MAX_BUNDLE_FILES) throw new HttpError(413, `files exceeds ${MAX_BUNDLE_FILES} entries`);
  const seen = new Map();
  const files = [];
  let hasEntry = false;
  let size = 0;
  for (const file of input) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || Object.keys(file).length !== 2 ||
        !Object.hasOwn(file, 'path') || typeof file.data !== 'string' || !Object.hasOwn(file, 'data')) {
      throw new HttpError(400, 'each file must be an object with path and base64 data');
    }
    const segments = validateRelativePath(file.path);
    let relative = '';
    for (const [i, part] of segments.entries()) {
      relative += (i ? '/' : '') + part;
      const isFile = i === segments.length - 1;
      const key = relative.toLowerCase();
      const previous = seen.get(key);
      if (previous && (previous.path !== relative || isFile || previous.isFile)) {
        throw new HttpError(400, 'conflicting file or directory paths');
      }
      seen.set(key, { path: relative, isFile });
    }
    // Node's decoder accepts missing padding, URL-safe characters and garbage;
    // requiring the exact round-trip also rejects nonzero unused padding bits.
    const bytes = Buffer.from(file.data, 'base64');
    if (bytes.toString('base64') !== file.data) throw new HttpError(400, 'file data must be canonical standard base64');
    size += bytes.length;
    if (size > MAX_CONTENT_BYTES) throw new HttpError(413, `files exceed ${MAX_CONTENT_BYTES} decoded bytes`);
    hasEntry ||= file.path === 'index.html' && bytes.length > 0;
    requireNoSecrets(bytes.toString('utf8'));
    files.push({ path: file.path, data: file.data, bytes });
  }
  if (!hasEntry) throw new HttpError(400, 'files must include a root index.html');
  files.sort(fileOrder);
  return { files, size, sha256: bundleSha256(files.map(({ path, data }) => ({ path, data }))) };
}

function validateUpload(body) {
  const legacy = Object.hasOwn(body, 'content');
  const folder = Object.hasOwn(body, 'files');
  if (legacy === folder) throw new HttpError(400, 'provide exactly one of content or files');
  if (folder) return validateBundle(body.files);
  const bytes = validateContent(body.content);
  return { bytes, size: bytes.length, sha256: sha256(bytes) };
}

// ---------------------------------------------------------------- app

export function createApp({ storage, verifyToken, config, audit = () => {}, now = () => new Date() }) {
  const publisherRole = config.publisherRole;
  const cache = { at: 0, metas: new Map() };
  const CACHE_MS = 15_000;
  const rate = new Map();

  const newId = () => `a${randomBytes(12).toString('base64url')}`;
  // Write to a fresh prefix first. Only an ETag-protected metadata write makes
  // the version visible; a failed write leaves at most unreferenced blobs.
  const versionPrefix = (id, n) => `${id}/v${String(n).padStart(4, '0')}-${randomBytes(12).toString('hex')}`;
  async function writeVersion(id, n, upload, created, by) {
    const prefix = versionPrefix(id, n);
    const info = { n, created, by, size: upload.size, sha256: upload.sha256 };
    if (!upload.files) {
      const key = `${prefix}/index.html`;
      await storage.put(key, upload.bytes, { ifNoneMatch: '*' });
      return { ...info, key };
    }
    for (let i = 0; i < upload.files.length; i += 8) {
      await Promise.all(upload.files.slice(i, i + 8).map(({ path, bytes }) =>
        storage.put(`${prefix}/${path}`, bytes, { ifNoneMatch: '*' })));
    }
    return { ...info, kind: 'folder', prefix, paths: upload.files.map(({ path }) => path) };
  }

  async function readBundle(info) {
    const files = [];
    let size = 0;
    for (let i = 0; i < info.paths.length; i += 8) {
      const batch = await Promise.all(info.paths.slice(i, i + 8).map(async (path) => {
        const got = await storage.get(`${info.prefix}/${path}`);
        if (!got) throw notFound();
        size += got.data.length;
        if (size > MAX_CONTENT_BYTES) throw new Error('stored artifact bundle exceeds decoded size limit');
        return { path, data: got.data.toString('base64') };
      }));
      files.push(...batch);
    }
    if (size !== info.size || bundleSha256(files) !== info.sha256) throw new Error('stored artifact bundle integrity check failed');
    return files;
  }

  async function readMeta(id) {
    if (!ID_RE.test(id)) throw notFound();
    const got = await storage.get(`${id}/meta.json`);
    if (!got) throw notFound();
    return { meta: JSON.parse(got.data.toString('utf8')), etag: got.etag };
  }
  async function writeMeta(meta, opts) {
    const r = await storage.put(`${meta.id}/meta.json`, Buffer.from(JSON.stringify(meta)), opts);
    cache.metas.set(meta.id, meta);
    return r;
  }

  async function allMetas() {
    if (Date.now() - cache.at < CACHE_MS) return [...cache.metas.values()];
    const ids = (await storage.listFolders()).filter((f) => ID_RE.test(f));
    const next = new Map();
    for (let i = 0; i < ids.length; i += 16) {
      await Promise.all(ids.slice(i, i + 16).map(async (id) => {
        try { const { meta } = await readMeta(id); next.set(id, meta); } catch { /* skip unreadable folder */ }
      }));
    }
    cache.metas = next;
    cache.at = Date.now();
    return [...next.values()];
  }

  const summary = (meta, role, principal) => ({
    id: meta.id,
    name: meta.name,
    owner: { oid: meta.owner.oid, name: meta.owner.name, upn: meta.owner.upn },
    scope: meta.scope,
    role,
    created: meta.created,
    updated: meta.updated,
    latest_version: meta.versions.length,
    // Only owners may see who else has access; deletion stays with the original owner.
    ...(role === 'owner' ? { acl: meta.acl, can_delete: meta.owner.oid === principal.oid } : {}),
  });

  function limit(principal) {
    const minute = Math.floor(Date.now() / 60_000);
    const cur = rate.get(principal.oid);
    if (!cur || cur.minute !== minute) { rate.set(principal.oid, { minute, n: 1 }); }
    else if (++cur.n > (config.rateLimitPerMinute || 300)) throw new HttpError(429, 'too many requests');
    if (rate.size > 5000) for (const [k, v] of rate) if (v.minute !== minute) rate.delete(k);
  }

  async function readJson(req) {
    const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'content-type must be application/json');
    const tooLarge = () => Object.assign(new HttpError(413, 'request body too large'), { closeConnection: true });
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw tooLarge();
    const chunks = [];
    let size = 0;
    for await (const c of req.iterator({ destroyOnReturn: false })) {
      size += c.length;
      if (size > MAX_BODY_BYTES) throw tooLarge();
      chunks.push(c);
    }
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
      return v;
    } catch { throw new HttpError(400, 'body must be a JSON object'); }
  }

  function send(res, status, body, extra = {}) {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': typeof body === 'string' || Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000',
      ...extra,
    });
    res.end(payload);
  }

  // Signed-in health check: proves the caller's token is accepted AND that this service can
  // write, read and delete in its blob container, so a setup flow can confirm the whole chain
  // without ever holding a storage credential. 200 only when every step works.
  async function storageProbe() {
    const prefix = `_health/${globalThis.crypto.randomUUID()}`;
    const key = `${prefix}/probe`;
    const body = Buffer.from(`ok ${now().toISOString()}`);
    const steps = { write: false, read: false, delete: false };
    try {
      await storage.put(key, body);
      steps.write = true;
      const got = await storage.get(key);
      steps.read = Boolean(got && Buffer.compare(got.data, body) === 0);
      if (!steps.read) throw new Error('read back a different value');
      await storage.deletePrefix(prefix);
      steps.delete = true;
      return [200, { ok: true, storage: steps }];
    } catch (err) {
      try { if (steps.write && !steps.delete) await storage.deletePrefix(prefix); } catch { /* best effort */ }
      const failed = Object.entries(steps).find(([, done]) => !done)?.[0] ?? 'unknown';
      return [503, { ok: false, storage: steps, error: `blob storage ${failed} failed` }];
    }
  }

  // ------------------------------------------------------------ routes

  async function route(req, res, principal, ev) {
    const url = new URL(req.url, 'http://x');
    const seg = url.pathname.split('/').filter(Boolean);
    const m = req.method;
    if (seg[0] === 'v1' && seg[1] === 'health' && seg.length === 2) {
      if (m !== 'GET') throw new HttpError(405, 'method not allowed');
      ev.action = 'health-check';
      return send(res, ...(await storageProbe()));
    }
    if (seg[0] !== 'v1' || seg[1] !== 'artifacts') throw notFound();
    const id = seg[2];
    const sub = seg[3];
    ev.artifact = id || null;

    if (seg.length === 2 && m === 'GET') {
      ev.action = 'list';
      const out = [];
      for (const meta of await allMetas()) {
        const role = roleFor(meta, principal);
        if (role) out.push(summary(meta, role, principal));
      }
      out.sort((a, b) => (a.updated < b.updated ? 1 : -1));
      return send(res, 200, { artifacts: out });
    }

    if (seg.length === 2 && m === 'POST') {
      ev.action = 'publish';
      if (!principal.roles.includes(publisherRole)) throw new HttpError(403, 'publishing requires the artifact publisher role');
      const body = await readJson(req);
      const name = validateName(body.name);
      const scope = validateScope(body.scope);
      const acl = validateAcl(body.acl);
      const upload = validateUpload(body);
      const nid = newId();
      ev.artifact = nid;
      const ts = now().toISOString();
      const version = await writeVersion(nid, 1, upload, ts, principal.oid);
      const meta = {
        id: nid, name, scope, acl, created: ts, updated: ts,
        owner: { oid: principal.oid, name: principal.name, upn: principal.upn },
        versions: [version],
      };
      await writeMeta(meta, { ifNoneMatch: '*' });
      return send(res, 201, summary(meta, 'owner', principal));
    }

    if (!id || !ID_RE.test(id)) throw notFound();

    // Everything below needs an existing artifact the caller may see.
    const { meta, etag } = await readMeta(id);
    const role = roleFor(meta, principal);
    if (!role) throw notFound(); // never reveal that a hidden artifact exists

    if (seg.length === 3 && m === 'GET') {
      ev.action = 'get';
      return send(res, 200, summary(meta, role, principal));
    }

    if ((sub === 'content' || sub === 'bundle') && seg.length === 4 && m === 'GET') {
      ev.action = 'read';
      const v = url.searchParams.has('v') ? Number(url.searchParams.get('v')) : meta.versions.length;
      if (!Number.isInteger(v) || v < 1 || v > meta.versions.length) throw notFound();
      const info = meta.versions[v - 1];
      if (sub === 'bundle') {
        if (info.kind !== 'folder') throw new HttpError(415, 'use content for a single-file version');
        const files = await readBundle(info);
        return send(res, 200, { files, version: v, sha256: info.sha256, role });
      }
      if (info.kind === 'folder') throw new HttpError(415, 'use bundle for a folder version');
      const got = await storage.get(info.key);
      if (!got) throw notFound();
      // Never served as text/html: this is data for an authenticated client to
      // render in its own sandbox, not a page for a browser to open.
      return send(res, 200, got.data, {
        'Content-Disposition': `attachment; filename="${id}-v${v}.html"`,
        'X-Artifact-Version': String(v),
        'X-Artifact-Sha256': info.sha256,
        'X-Artifact-Role': role,
      });
    }

    if (sub === 'content' && seg.length === 4 && m === 'PUT') {
      ev.action = 'update';
      if (!atLeast(role, 'editor')) throw new HttpError(403, 'editor access required');
      const body = await readJson(req);
      const upload = validateUpload(body);
      const n = meta.versions.length + 1;
      const ts = now().toISOString();
      meta.versions.push(await writeVersion(id, n, upload, ts, principal.oid));
      meta.updated = ts;
      await writeMeta(meta, { ifMatch: etag }); // concurrent update -> 409, caller retries
      return send(res, 200, summary(meta, role, principal));
    }

    if (sub === 'acl' && seg.length === 4 && m === 'PUT') {
      ev.action = 'set-acl';
      if (role !== 'owner') throw new HttpError(403, 'only owners can change sharing');
      const body = await readJson(req);
      meta.scope = validateScope(body.scope ?? meta.scope);
      meta.acl = body.acl === undefined ? meta.acl : validateAcl(body.acl);
      meta.updated = now().toISOString();
      await writeMeta(meta, { ifMatch: etag });
      const updatedRole = roleFor(meta, principal);
      return send(res, 200, updatedRole ? summary(meta, updatedRole, principal) : { id, role: null, scope: meta.scope, name: meta.name });
    }

    if (seg.length === 3 && m === 'DELETE') {
      ev.action = 'delete';
      if (meta.owner.oid !== principal.oid) throw new HttpError(403, 'only the original owner can delete');
      await storage.deletePrefix(id);
      cache.metas.delete(id);
      return send(res, 200, { deleted: true });
    }

    throw new HttpError(405, 'method not allowed');
  }

  // ------------------------------------------------------------ entry point

  return async function handle(req, res) {
    const ev = { ts: now().toISOString(), method: req.method, path: (req.url || '').split('?')[0].replace(/a[A-Za-z0-9_-]{16}/g, ':id'), oid: null, upn: null, action: null, artifact: null, status: 0, ip: req.socket?.remoteAddress };
    try {
      if (req.method === 'GET' && req.url === '/healthz') { ev.action = 'health'; ev.status = 200; return send(res, 200, { ok: true }); }
      if (req.headers.origin) throw new HttpError(403, 'browser cross-origin requests are not accepted');
      const token = bearerFrom(req);
      if (!token) throw new AuthError('missing bearer token');
      const principal = await verifyToken(token);
      ev.oid = principal.oid; ev.upn = principal.upn;
      limit(principal);
      await route(req, res, principal, ev);
      ev.status = res.statusCode;
    } catch (err) {
      let status = err.status || 500;
      let message = err.message;
      if (err instanceof ConflictError) { status = 409; message = 'the artifact changed while you were editing; fetch it again and retry'; }
      else if (!err.status) { status = 500; message = 'internal error'; ev.error = String(err.stack || err.message).slice(0, 500); }
      ev.status = status;
      if (!res.headersSent) {
        const extra = status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
        if (err.closeConnection) extra.Connection = 'close';
        send(res, status, { error: message }, extra);
      }
    } finally {
      audit(ev);
    }
  };
}
