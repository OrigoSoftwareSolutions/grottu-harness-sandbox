import test from 'node:test';
import assert from 'node:assert/strict';
import { createManagedIdentityTokenProvider } from '../src/storage.js';

const reply = (token) => new Response(JSON.stringify({ access_token: token, expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));

test('VM: uses the instance metadata address', async () => {
  let seen;
  const get = createManagedIdentityTokenProvider({ env: {}, fetchImpl: async (url, init) => { seen = { url, init }; return reply('vm'); } });
  assert.equal(await get(), 'vm');
  assert.match(seen.url, /^http:\/\/169\.254\.169\.254\//);
  assert.equal(seen.init.headers.Metadata, 'true');
});

test('App Service: uses IDENTITY_ENDPOINT with its header', async () => {
  let seen;
  const env = { IDENTITY_ENDPOINT: 'http://127.0.0.1:41000/msi/token', IDENTITY_HEADER: 'h' };
  const get = createManagedIdentityTokenProvider({ env, clientId: 'c', fetchImpl: async (url, init) => { seen = { url, init }; return reply('app'); } });
  assert.equal(await get(), 'app');
  assert.match(seen.url, /^http:\/\/127\.0\.0\.1:41000\/msi\/token\?api-version=2019-08-01&resource=https/);
  assert.match(seen.url, /client_id=c/);
  assert.equal(seen.init.headers['X-IDENTITY-HEADER'], 'h');
});
