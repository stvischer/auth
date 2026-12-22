// Test harness: a fresh database per test file and a license server on a free port.
// TEST_DATABASE_URL picks the database: mariadb://, mysql://, postgres:// (a user that may create
// databases), e.g. mariadb://root:test@127.0.0.1:33306/license_test. Without it, every test runs
// on a SQLite file in the temp directory.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createLicenseServer } from '../src/server.js';
import { seed } from '../src/admin.js';
import { PASSWORD_RELAY_GRANT, SERVER_ID_HEADER, SERVER_TIME_HEADER } from '../src/protocol.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'sqlite:';

/** 'mariadb' (also for mysql://, whichever server answers), 'postgres' or 'sqlite'. */
export const TEST_DATABASE_KIND = { 'mariadb:': 'mariadb', 'mysql:': 'mariadb', 'postgres:': 'postgres', 'postgresql:': 'postgres', 'sqlite:': 'sqlite' }[
  new URL(TEST_DATABASE_URL).protocol
];

/** Skip reason for tests that need several instances on one database (not SQLite). */
export const skipOnSqlite = TEST_DATABASE_KIND === 'sqlite' ? 'needs a database server (TEST_DATABASE_URL), not SQLite' : false;

export const SERVER_A1 = '17271819-9f5c-4afb-b703-44dfafd90631';
export const SERVER_A2 = '2a0e5b1c-3d4f-4a6b-8c7d-9e0f1a2b3c4d';
export const SERVER_B1 = '81fda9c0-bac3-41dc-b300-8031d3991d98';

export async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Creates an empty database and returns its URL. */
export async function createTestDatabase() {
  const name = `lstest_${randomBytes(6).toString('hex')}`;
  const base = new URL(TEST_DATABASE_URL);
  if (TEST_DATABASE_KIND === 'sqlite') {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lstest-'));
    return { url: `sqlite:${path.join(dir, `${name}.db`)}`, drop: () => rm(dir, { recursive: true, force: true }) };
  }
  const url = new URL(base);
  url.pathname = `/${name}`;
  if (TEST_DATABASE_KIND === 'postgres') {
    const { default: pg } = await import('pg');
    const admin = async (sql) => {
      const maintenance = new URL(base);
      maintenance.pathname = '/postgres';
      const c = new pg.Client({ connectionString: maintenance.href });
      await c.connect();
      try {
        await c.query(sql);
      } finally {
        await c.end();
      }
    };
    await admin(`CREATE DATABASE ${name} ENCODING 'UTF8'`);
    return { url: url.href, drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
  }
  const mariadb = await import('mariadb');
  const admin = async (sql) => {
    const c = await mariadb.createConnection({
      host: base.hostname,
      port: Number(base.port || 3306),
      user: decodeURIComponent(base.username),
      password: decodeURIComponent(base.password),
      allowPublicKeyRetrieval: base.searchParams.get('allowPublicKeyRetrieval') === 'true',
    });
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  };
  await admin(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  return { url: url.href, drop: () => admin(`DROP DATABASE IF EXISTS ${name}`) };
}

export const SEED = {
  customers: [
    {
      id: 'customer-a',
      name: 'Customer A',
      license: { status: 'active', leaseGracePeriodSeconds: 600 },
      client: {
        clientId: 'customer-a',
        clientSecret: 'secret-a',
        audience: 'http://customer-a.localhost',
        backchannelLogoutUri: 'http://127.0.0.1:1/auth/backchannel-logout',
        offlineLogin: true,
      },
      accounts: [
        { email: 'alice@a.test', password: 'sandbox', name: 'Alice' },
        { email: 'bob@a.test', password: 'sandbox', name: 'Bob' },
      ],
    },
    {
      id: 'customer-b',
      name: 'Customer B',
      license: { status: 'active' },
      client: {
        clientId: 'customer-b',
        clientSecret: 'secret-b',
        audience: 'http://customer-b.localhost',
        backchannelLogoutUri: 'http://127.0.0.1:1/auth/backchannel-logout',
        offlineLogin: false,
      },
      accounts: [{ email: 'carol@b.test', password: 'sandbox', name: 'Carol' }],
    },
  ],
};

/**
 * Starts a seeded license server. `backchannel` replaces the back-channel URI of both customers.
 * @param {{ options?: object, seedData?: object, backchannel?: string }} [opts]
 */
export async function startLicenseServer({ options = {}, seedData = SEED, backchannel } = {}) {
  const db = await createTestDatabase();
  const keysDir = await mkdtemp(path.join(os.tmpdir(), 'ls-keys-'));
  const port = await freePort();
  const alerts = [];
  const server = await createLicenseServer({
    issuer: `http://localhost:${port}`,
    databaseUrl: db.url,
    keysDir,
    allowInsecureLocalhost: true,
    outboxPollIntervalMs: 50,
    backchannel: { baseMs: 20, maxMs: 200, alertAfterAttempts: 3, maxAttempts: 6, timeoutMs: 1000 },
    log: () => {},
    onAlert: (a) => alerts.push(a),
    ...options,
  });
  const data = structuredClone(seedData);
  if (backchannel) for (const c of data.customers) c.client.backchannelLogoutUri = backchannel;
  await seed(server.pool, data);
  await server.listen(port, '127.0.0.1');
  const base = `http://localhost:${port}`;
  return {
    server,
    base,
    keysDir,
    alerts,
    db,
    async stop() {
      await this.server.close();
      await db.drop();
    },
  };
}

export const basic = (id, secret) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;

/** Calls the token endpoint like a customer server would. */
export async function tokenRequest(base, params, { clientId = 'customer-a', secret = 'secret-a', serverId = SERVER_A1, headers = {} } = {}) {
  const res = await fetch(`${base}/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(clientId ? { authorization: basic(clientId, secret) } : {}),
      ...(serverId ? { [SERVER_ID_HEADER]: serverId, [SERVER_TIME_HEADER]: String(Date.now()) } : {}),
      ...headers,
    },
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: await res.json() };
}

export const relayLogin = (base, { username = 'alice@a.test', password = 'sandbox', ofk, ...rest } = {}, opts) =>
  tokenRequest(base, { grant_type: PASSWORD_RELAY_GRANT, username, password, scope: 'openid', ...(ofk ? { ofk } : {}), ...rest }, opts);

export const refresh = (base, refreshToken, opts) => tokenRequest(base, { grant_type: 'refresh_token', refresh_token: refreshToken }, opts);

/** Calls a sync endpoint like a customer server would. */
export async function syncRequest(base, method, pathname, { clientId = 'customer-a', secret = 'secret-a', serverId = SERVER_A1, body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      authorization: basic(clientId, secret),
      ...(serverId ? { [SERVER_ID_HEADER]: serverId } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

export const decodeJwt = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));

/** Polls until fn returns truthy or the timeout passes. */
export async function waitFor(fn, { timeout = 3000, interval = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, interval));
  }
}
