// E2E harness: the real license server (MariaDB), the real auth server (customer server on plain
// Node http, from the browser harness), and auth clients in Node or headless Chromium.
// Needs TEST_DATABASE_URL (see packages/license-server/README.md); the tests skip without it.
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAuthClient } from '@stvischer/auth-client';
import { createLicenseServer } from '@stvischer/license-server';
import { seed } from '../../packages/license-server/src/admin.js';
import { createTestDatabase, freePort, SEED } from '../../packages/license-server/test/helpers.js';
import { startCustomerServer, waitFor } from '../browser/harness.mjs';

export { sleep, waitFor } from '../browser/harness.mjs';
export const skipWithoutDb = process.env.TEST_DATABASE_URL ? false : 'TEST_DATABASE_URL not set';

const OFFLINE_STORE_KEY = 'SANDBOX_ONLY_e2e-offline-store-key-0123456789';

/**
 * @param {{ license?: object, ls?: object, auth?: object, clientOptions?: object }} [opts]
 *   license: overrides for customer A's license in the seed; ls: license server options;
 *   auth: auth server options.
 */
export async function startE2E({ license = {}, ls: lsOptions = {}, auth: authOptions = {}, clientOptions = {} } = {}) {
  const db = await createTestDatabase();
  const keysDir = await mkdtemp(path.join(os.tmpdir(), 'e2e-keys-'));
  const lsPort = await freePort();
  const customerPort = await freePort();
  const issuer = `http://localhost:${lsPort}`;
  const alerts = [];

  const data = structuredClone(SEED);
  data.customers[0].license = { ...data.customers[0].license, ...license };
  data.customers[0].client.backchannelLogoutUri = `http://127.0.0.1:${customerPort}/auth/backchannel-logout`;

  const env = {
    db,
    issuer,
    alerts,
    ls: null,
    customer: null,
    clients: [],
    async startLicenseServer({ seedData } = {}) {
      const server = await createLicenseServer({
        issuer,
        databaseUrl: db.url,
        keysDir,
        allowInsecureLocalhost: true,
        outboxPollIntervalMs: 50,
        backchannel: { baseMs: 50, maxMs: 500, alertAfterAttempts: 5, maxAttempts: 50, timeoutMs: 1000 },
        log: () => {},
        onAlert: (a) => alerts.push(a),
        ...lsOptions,
      });
      if (seedData) await seed(server.pool, seedData);
      await server.listen(lsPort, '127.0.0.1');
      env.ls = server;
      return server;
    },
    /** Takes the license server down (DB and keys stay). */
    async stopLicenseServer() {
      await env.ls?.close();
      env.ls = null;
    },
    async waitMode(mode) {
      await waitFor(() => env.customer.auth.mode === mode, { what: `customer server ${mode}`, timeout: 10000 });
    },
    async query(sql, params) {
      const pool = env.ls?.pool;
      if (!pool) throw new Error('license server is down');
      return pool.query(sql, params);
    },
    /** A Node auth client for the customer server, logging in through the real login form. */
    client({ username = 'alice@a.test', password = 'sandbox', ...options } = {}) {
      const c = createAuthClient({
        serverUrl: env.customer.publicUrl,
        clientId: 'customer-a',
        redirectUri: `${env.customer.publicUrl}/callback`,
        fetch: (input, init) => fetch(local(input), init),
        WebSocket: LocalWebSocket,
        authorize: (url) => formLogin(url, username, password),
        reconnect: { baseMs: 50, maxMs: 500 },
        ...clientOptions,
        ...options,
      });
      c.log = [];
      c.events.on('*', (payload, name) => c.log.push([name, payload]));
      c.seen = (name) => c.log.filter(([n]) => n === name).map(([, p]) => p);
      env.clients.push(c);
      return c;
    },
    /** Raw API call with a given access token. */
    async api(token) {
      const res = await fetch(`${env.customer.base}/api/whoami`, { headers: { authorization: `Bearer ${token}` } });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async stop() {
      for (const c of env.clients) c.close();
      await env.customer?.stop();
      await env.ls?.close();
      await db.drop();
    },
  };

  /** Rewrites *.localhost to 127.0.0.1 for Node (the browser does this through host rules). */
  const local = (input) => String(input).replace(`customer-a.localhost:${customerPort}`, `127.0.0.1:${customerPort}`);
  class LocalWebSocket extends globalThis.WebSocket {
    constructor(url, protocols) {
      super(local(url), protocols);
    }
  }

  /** Plays the login form: GET the form, POST the credentials, return the redirect location. */
  async function formLogin(url, username, password) {
    const page = await fetch(local(url));
    const html = await page.text();
    const field = (name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
    if (!field('request_id')) throw new Error(`no login form (${page.status}): ${html.slice(0, 200)}`);
    const res = await fetch(`${env.customer.base}/auth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request_id: field('request_id'), csrf: field('csrf'), username, password }).toString(),
    });
    const location = res.headers.get('location');
    if (location) return location;
    const message = /class="error"[^>]*>([^<]*)</.exec(await res.text())?.[1] ?? '';
    const error = new Error(`login form answered ${res.status}: ${message}`);
    error.status = res.status;
    throw error;
  }

  await env.startLicenseServer({ seedData: data });
  env.customer = await startCustomerServer({
    licenseServer: { issuer },
    port: customerPort,
    authOptions: {
      offlineLogin: true,
      offlineStoreKey: OFFLINE_STORE_KEY,
      healthCheck: { intervalSeconds: 0.1, failuresToOffline: 2, successesToOnline: 2, timeoutMs: 400 },
      ...authOptions,
    },
  });
  await waitFor(() => env.customer.auth.status().issuer && env.customer.auth.internals.lease.valid(), { what: 'discovery and lease', timeout: 10000 });
  return env;
}
