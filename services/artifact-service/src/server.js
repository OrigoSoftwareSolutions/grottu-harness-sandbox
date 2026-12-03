#!/usr/bin/env node
import http from 'node:http';
import { loadConfig } from './config.js';
import { createVerifier, createJwksKeyResolver } from './auth.js';
import { createApp } from './app.js';
import { createAzureBlobStorage, createFsStorage, createManagedIdentityTokenProvider } from './storage.js';

let config;
try { config = loadConfig(); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }

const storage = config.storage.kind === 'fs'
  ? createFsStorage(config.storage.root)
  : createAzureBlobStorage({
      account: config.storage.account,
      container: config.storage.container,
      getToken: createManagedIdentityTokenProvider({ clientId: config.storage.identityClientId }),
    });

const verifyToken = createVerifier({ config, resolveKey: createJwksKeyResolver({ tenantId: config.tenantId }) });
// One JSON line per request on stdout: ship it to your log pipeline / SIEM.
const audit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const app = createApp({ storage, verifyToken, config, audit });

const server = http.createServer((req, res) => { app(req, res); });
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.maxHeadersCount = 50;
server.listen(config.port, config.bind, () => {
  process.stderr.write(`artifact-service listening on ${config.bind}:${config.port} (storage=${config.storage.kind})\n`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
