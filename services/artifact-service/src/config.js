// Configuration from environment variables. Refuses to start on anything missing
// or malformed: a half-configured auth service must not come up at all.

import { isGuid } from './auth.js';

export function loadConfig(env = process.env) {
  const problems = [];
  const need = (k) => { if (!env[k]) problems.push(`${k} is required`); return env[k] || ''; };

  const tenantId = need('ENTRA_TENANT_ID');
  if (tenantId && !isGuid(tenantId)) problems.push('ENTRA_TENANT_ID must be a GUID');
  const apiClientId = need('ENTRA_API_CLIENT_ID');
  if (apiClientId && !isGuid(apiClientId)) problems.push('ENTRA_API_CLIENT_ID must be a GUID');

  const storageKind = env.STORAGE || 'azure';
  const storage = { kind: storageKind };
  if (storageKind === 'azure') {
    storage.account = need('AZURE_STORAGE_ACCOUNT');
    storage.container = env.AZURE_STORAGE_CONTAINER || 'artifacts';
    storage.identityClientId = env.AZURE_IDENTITY_CLIENT_ID || undefined;
  } else if (storageKind === 'fs') {
    storage.root = need('FS_ROOT');
  } else problems.push('STORAGE must be "azure" or "fs"');

  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT must be 1-65535');

  if (problems.length) throw new Error(`invalid configuration:\n  ${problems.join('\n  ')}`);

  return {
    tenantId: tenantId.toLowerCase(),
    audiences: [apiClientId.toLowerCase(), `api://${apiClientId.toLowerCase()}`],
    requiredScope: env.REQUIRED_SCOPE || 'artifacts.access',
    publisherRole: env.PUBLISHER_ROLE || 'Artifact.Publisher',
    rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE || 300),
    // Loopback by default: put TLS termination in front, or set BIND deliberately.
    bind: env.BIND || '127.0.0.1',
    port,
    storage,
  };
}
