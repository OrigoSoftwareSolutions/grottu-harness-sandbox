// Entra ID access-token verification. Zero dependencies (node:crypto only).
//
// Every request is verified here, in the service itself. A reverse proxy in
// front is welcome but never trusted to have done this job.
//
// Fails closed: any doubt about a token means the request is rejected.

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isGuid = (s) => typeof s === 'string' && GUID.test(s);

function b64urlToBuffer(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new AuthError('malformed token');
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function parseJsonPart(s) {
  try {
    const v = JSON.parse(b64urlToBuffer(s).toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError('malformed token');
  }
}

// Fetches and caches the tenant signing keys. An unknown key id triggers at
// most one refetch per `minRefetchMs`, so a flood of forged key ids cannot be
// turned into a flood of requests to Microsoft.
export function createJwksKeyResolver({ tenantId, fetchImpl = fetch, minRefetchMs = 5 * 60 * 1000, now = Date.now }) {
  const url = `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
  let keys = new Map();
  let fetchedAt = 0;
  let inflight = null;

  async function refetch() {
    if (inflight) return inflight;
    inflight = (async () => {
      const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`jwks HTTP ${res.status}`);
      const body = await res.json();
      const next = new Map();
      for (const jwk of body.keys || []) {
        if (jwk.kty === 'RSA' && jwk.kid && jwk.n && jwk.e) next.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
      }
      if (!next.size) throw new Error('jwks contained no usable keys');
      keys = next;
      fetchedAt = now();
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return async function resolve(kid) {
    if (keys.has(kid)) return keys.get(kid);
    if (now() - fetchedAt >= minRefetchMs) {
      try { await refetch(); } catch { /* fall through: fail closed below */ }
    }
    const key = keys.get(kid);
    if (!key) throw new AuthError('unknown signing key');
    return key;
  };
}

// config: { tenantId, audiences: string[], requiredScope }
// resolveKey: async (kid) => KeyObject
export function createVerifier({ config, resolveKey, now = () => Math.floor(Date.now() / 1000) }) {
  const issuer = `https://login.microsoftonline.com/${config.tenantId}/v2.0`;
  const skew = 60;

  return async function verifyToken(token) {
    if (typeof token !== 'string' || token.length > 16 * 1024) throw new AuthError('malformed token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('malformed token');
    const header = parseJsonPart(parts[0]);
    // Pin the algorithm. Never trust the header to choose it ("none", HS256 confusion).
    if (header.alg !== 'RS256') throw new AuthError('unsupported algorithm');
    if (typeof header.kid !== 'string') throw new AuthError('missing key id');

    const key = await resolveKey(header.kid);
    const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64urlToBuffer(parts[2]));
    if (!ok) throw new AuthError('bad signature');

    const c = parseJsonPart(parts[1]);
    const t = now();
    if (typeof c.exp !== 'number' || c.exp + skew < t) throw new AuthError('token expired');
    if (typeof c.nbf === 'number' && c.nbf - skew > t) throw new AuthError('token not yet valid');
    if (c.iss !== issuer) throw new AuthError('wrong issuer');
    if (c.tid !== config.tenantId) throw new AuthError('wrong tenant');
    if (typeof c.aud !== 'string' || !config.audiences.includes(c.aud)) throw new AuthError('wrong audience');
    if (c.ver !== '2.0') throw new AuthError('unsupported token version');
    if (!isGuid(c.oid)) throw new AuthError('token has no user object id');

    // Delegated user tokens only: app-only tokens carry no scp.
    const scopes = typeof c.scp === 'string' ? c.scp.split(' ') : [];
    if (!scopes.includes(config.requiredScope)) throw new AuthError('missing required scope', 403);

    const roles = Array.isArray(c.roles) ? c.roles.filter((r) => typeof r === 'string') : [];
    const groups = Array.isArray(c.groups) ? c.groups.filter(isGuid).map((g) => g.toLowerCase()) : [];
    // Group overage: Entra omits `groups` when the user is in too many. We do not
    // guess; group grants then simply do not apply to this request (fail closed).
    const groupsOverage = !!(c._claim_names && c._claim_names.groups);

    return {
      oid: c.oid.toLowerCase(),
      tid: c.tid,
      name: typeof c.name === 'string' ? c.name : null,
      upn: typeof c.preferred_username === 'string' ? c.preferred_username : null,
      roles,
      groups,
      groupsOverage,
      exp: c.exp,
    };
  };
}

export function bearerFrom(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(h);
  return m ? m[1] : null;
}
