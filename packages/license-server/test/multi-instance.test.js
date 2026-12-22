// Spec: single-session-enforcement "Atomic session replacement" (two instances) and
// license-server-storage (concurrent migration, one back-channel delivery with two outbox workers).
// Needs a database server: skipped on SQLite, which supports one instance only.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLicenseServer } from '../src/server.js';
import { seed } from '../src/admin.js';
import { loadSigningKeys } from '../src/keys.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import * as repo from '../src/repository.js';
import { createTestDatabase, freePort, relayLogin, SEED, skipOnSqlite, waitFor } from './helpers.js';

describe('two license server instances on one database', { skip: skipOnSqlite }, () => {
  let db;
  let receiver;
  const deliveries = [];
  const instances = [];

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        deliveries.push(new URLSearchParams(body).get('logout_token'));
        res.writeHead(200).end();
      });
    });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    db = await createTestDatabase();
    const keysDir = await mkdtemp(path.join(os.tmpdir(), 'ls-keys-'));
    // Create the key set first: two instances in one process must not both create keys.json at once
    // (this test is about the database, not about key creation).
    await loadSigningKeys(keysDir, { overlapSeconds: 3600 });
    const ports = [await freePort(), await freePort()];
    const options = () => ({
      issuer: `http://localhost:${ports[0]}`,
      databaseUrl: db.url,
      keysDir,
      allowInsecureLocalhost: true,
      outboxPollIntervalMs: 20,
      backchannel: { baseMs: 20, maxMs: 200, alertAfterAttempts: 3, maxAttempts: 6, timeoutMs: 1000 },
      log: () => {},
      onAlert: () => {},
    });
    // Both start at the same time against the empty database: both migrate.
    const servers = await Promise.all(ports.map(() => createLicenseServer(options())));
    for (const [i, server] of servers.entries()) {
      await server.listen(ports[i], '127.0.0.1');
      instances.push({ server, base: `http://localhost:${ports[i]}` });
    }
    const data = structuredClone(SEED);
    for (const c of data.customers) c.client.backchannelLogoutUri = `http://127.0.0.1:${receiver.address().port}/auth/backchannel-logout`;
    await seed(servers[0].pool, data);
  });

  after(async () => {
    for (const { server } of instances) await server.close();
    await new Promise((r) => receiver?.close(r));
    await db?.drop();
  });

  test('simultaneous starts apply every migration exactly once', async () => {
    const rows = await instances[0].server.pool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(
      rows.map((r) => r.version),
      MIGRATIONS.map((m) => m.version),
    );
  });

  test('logins for one account on both instances at once leave exactly one active session', async () => {
    const pool = instances[0].server.pool;
    const alice = await repo.findAccountByEmail(pool, 'alice@a.test');
    for (let round = 0; round < 5; round += 1) {
      const results = await Promise.all([
        relayLogin(instances[0].base),
        relayLogin(instances[1].base),
        relayLogin(instances[0].base),
        relayLogin(instances[1].base),
      ]);
      assert.ok(
        results.every((r) => r.status === 200),
        JSON.stringify(results.map((r) => r.status)),
      );
      assert.equal((await repo.activeSessionsForAccount(pool, alice.id)).length, 1, `round ${round}`);
    }
    const revoked = await pool.query("SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND status = 'revoked' AND revoked_reason = 'superseded'", [
      alice.id,
    ]);
    assert.equal(revoked[0].n, 19);
  });

  test('each revocation is delivered to the back channel exactly once', async () => {
    const pool = instances[0].server.pool;
    // Every superseded session above was queued; both outbox workers have been running.
    const queued = await pool.query("SELECT COUNT(*) AS n FROM outbox WHERE type = 'session.revoked'");
    assert.ok(queued[0].n >= 19);
    await waitFor(async () => (await pool.query('SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NULL'))[0].n === 0, { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 300)); // give a second delivery the chance to show up
    assert.equal(deliveries.length, queued[0].n);
    const sids = deliveries.map((jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).sid);
    assert.equal(new Set(sids).size, sids.length, 'no session was delivered twice');
  });
});
