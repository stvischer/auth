// Spec: customer-server-login (license-server side): server UUIDs, relay grant, server–account links.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as admin from '../src/admin.js';
import * as repo from '../src/repository.js';
import { decodeJwt, relayLogin, SERVER_A1, SERVER_A2, SERVER_B1, startLicenseServer, syncRequest } from './helpers.js';

describe('server UUID on every call', () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test("first contact registers the UUID for the client's customer", async () => {
    const fresh = '5d2a1f3e-0b4c-4d6e-8f9a-1b2c3d4e5f60';
    assert.equal(await repo.findServer(t.server.pool, fresh), undefined);
    const r = await syncRequest(t.base, 'GET', '/sync/lease', { serverId: fresh });
    assert.equal(r.status, 200);
    const s = await repo.findServer(t.server.pool, fresh);
    assert.equal(s.customerId, 'customer-a');
    assert.ok(s.firstContactAt instanceof Date);
    assert.ok(t.alerts.some((a) => a.type === 'new_server_uuid' && a.serverId === fresh));
  });

  test('touchServer: simultaneous first contacts create the server once; blocked and foreign servers keep their contact time', async () => {
    const id = '6e3b2a4f-1c5d-4e7f-9a0b-2c3d4e5f6a71';
    const results = await Promise.all(Array.from({ length: 8 }, () => repo.touchServer(t.server.pool, { id, customerId: 'customer-a', driftMs: 5 })));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.ok(results.every((r) => r.server.id === id && r.server.customerId === 'customer-a'));

    const before = (await repo.findServer(t.server.pool, id)).lastContactAt;
    await new Promise((r) => setTimeout(r, 15));
    const foreign = await repo.touchServer(t.server.pool, { id, customerId: 'customer-b', driftMs: 99 });
    assert.equal(foreign.created, false);
    assert.equal(foreign.server.customerId, 'customer-a');
    assert.equal(foreign.server.lastContactAt.getTime(), before.getTime());
    assert.equal(foreign.server.lastDriftMs, 5);

    await repo.setServerBlocked(t.server.pool, id, true);
    const blocked = await repo.touchServer(t.server.pool, { id, customerId: 'customer-a', driftMs: 7 });
    assert.equal(blocked.server.blocked, true);
    assert.equal(blocked.server.lastContactAt.getTime(), before.getTime());

    await repo.setServerBlocked(t.server.pool, id, false);
    const again = await repo.touchServer(t.server.pool, { id, customerId: 'customer-a', driftMs: 7 });
    assert.equal(again.created, false);
    assert.ok(again.server.lastContactAt.getTime() > before.getTime());
    assert.equal(again.server.lastDriftMs, 7);
  });

  test('missing header: 400 invalid_request at the token endpoint and the sync endpoints', async () => {
    const r = await relayLogin(t.base, {}, { serverId: null });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_request');
    const s = await syncRequest(t.base, 'GET', '/sync/lease', { serverId: null });
    assert.equal(s.status, 400);
    assert.equal(s.body.error, 'invalid_request');
  });

  test('malformed header: 400', async () => {
    const r = await relayLogin(t.base, {}, { serverId: 'customer-a' });
    assert.equal(r.status, 400);
  });

  test('UUID of another customer: 403', async () => {
    await relayLogin(t.base, {}, { serverId: SERVER_A1 });
    const r = await relayLogin(t.base, { username: 'carol@b.test' }, { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_A1 });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'server_forbidden');
    assert.equal(r.body.access_token, undefined);
  });

  test('blocked server: 403 and no tokens', async () => {
    const blocked = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
    await syncRequest(t.base, 'GET', '/sync/lease', { serverId: blocked });
    await admin.setServerBlocked(t.server.pool, blocked, true);
    const r = await relayLogin(t.base, {}, { serverId: blocked });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'server_blocked');
    assert.equal(r.body.access_token, undefined);
    const lease = await syncRequest(t.base, 'GET', '/sync/lease', { serverId: blocked });
    assert.equal(lease.status, 403);
  });

  test('clock drift is recorded and alerted', async () => {
    const res = await fetch(`${t.base}/sync/lease`, {
      headers: {
        authorization: `Basic ${Buffer.from('customer-a:secret-a').toString('base64')}`,
        'x-server-id': SERVER_A2,
        'x-server-time': String(Date.now() + 120_000),
      },
    });
    assert.equal(res.status, 200);
    const s = await repo.findServer(t.server.pool, SERVER_A2);
    assert.ok(s.lastDriftMs > 100_000);
    assert.ok(t.alerts.some((a) => a.type === 'clock_drift' && a.serverId === SERVER_A2));
  });
});

describe('password relay grant', () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('relay login: srv is the UUID, older session superseded', async () => {
    const first = await relayLogin(t.base);
    assert.equal(first.status, 200);
    const s1 = decodeJwt(first.body.access_token).sid;
    const second = await relayLogin(t.base);
    const at = decodeJwt(second.body.access_token);
    assert.equal(at.srv, SERVER_A1);
    const old = await repo.findSession(t.server.pool, s1);
    assert.equal(old.status, 'revoked');
    assert.equal(old.revokedReason, 'superseded');
    assert.equal(second.body.credentials_version, 1);
    assert.equal(second.body.offline_login, true);
  });

  test('relay without client credentials: invalid_client', async () => {
    const r = await relayLogin(t.base, {}, { clientId: null });
    assert.equal(r.body.error, 'invalid_client');
    const wrong = await relayLogin(t.base, {}, { secret: 'wrong' });
    assert.equal(wrong.body.error, 'invalid_client');
  });

  test('account of another customer: rejected, no link written', async () => {
    const r = await relayLogin(t.base, { username: 'alice@a.test' }, { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_grant');
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    assert.equal(await repo.findLink(t.server.pool, SERVER_B1, alice.id), undefined);
  });

  test('wrong password and unknown account give the same error', async () => {
    const wrong = await relayLogin(t.base, { password: 'nope' });
    const unknown = await relayLogin(t.base, { username: 'nobody@a.test' });
    assert.equal(wrong.body.error, 'invalid_grant');
    assert.deepEqual(wrong.body, unknown.body);
  });

  test('disabled account cannot log in', async () => {
    await admin.addAccount(t.server.pool, { customerId: 'customer-a', email: 'dora@a.test', password: 'pw' });
    await admin.setAccountDisabled(t.server.pool, 'dora@a.test', true);
    const r = await relayLogin(t.base, { username: 'dora@a.test', password: 'pw' });
    assert.equal(r.body.error, 'invalid_grant');
  });

  test('rate limit per account', async () => {
    const limited = await startLicenseServer({ options: { rateLimits: { account: { max: 2, windowSeconds: 60 } } } });
    try {
      await relayLogin(limited.base, { password: 'x' });
      await relayLogin(limited.base, { password: 'x' });
      const r = await relayLogin(limited.base);
      assert.equal(r.status, 429);
      assert.equal(r.body.error, 'rate_limited');
    } finally {
      await limited.stop();
    }
  });

  test('rate limit per end-user IP: end_user_ip counts, a value that is no IP address falls back to the caller', async () => {
    const limited = await startLicenseServer({ options: { rateLimits: { ip: { max: 1, windowSeconds: 60 } } } });
    try {
      const as = (endUserIp, i) => relayLogin(limited.base, { username: `nobody${i}@a.test`, password: 'x', end_user_ip: endUserIp });
      assert.notEqual((await as('198.51.100.1', 1)).status, 429);
      assert.equal((await as('198.51.100.1', 2)).status, 429, 'same end user');
      assert.notEqual((await as('198.51.100.2', 3)).status, 429, 'another end user');
      // Not an IP: counted for the caller's own address, so made-up values don't open new windows.
      assert.notEqual((await as('random-1', 4)).status, 429);
      assert.equal((await as('random-2', 5)).status, 429);
    } finally {
      await limited.stop();
    }
  });

  test('server–account link: first login sets both times, later login only the latest', async () => {
    const bob = await repo.findAccountByEmail(t.server.pool, 'bob@a.test');
    await relayLogin(t.base, { username: 'bob@a.test' }, { serverId: SERVER_A2 });
    const first = await repo.findLink(t.server.pool, SERVER_A2, bob.id);
    assert.equal(first.firstLoginAt.getTime(), first.latestLoginAt.getTime());
    await new Promise((r) => setTimeout(r, 20));
    await relayLogin(t.base, { username: 'bob@a.test' }, { serverId: SERVER_A2 });
    const later = await repo.findLink(t.server.pool, SERVER_A2, bob.id);
    assert.equal(later.firstLoginAt.getTime(), first.firstLoginAt.getTime());
    assert.ok(later.latestLoginAt > first.latestLoginAt);
  });

  test('registering a customer: any server with its credentials and a UUID can relay, tokens carry its audience', async () => {
    await admin.seed(t.server.pool, {
      customers: [
        {
          id: 'customer-c',
          client: { clientId: 'customer-c', clientSecret: 'secret-c', audience: 'https://c.example' },
          accounts: [{ email: 'eve@c.test', password: 'pw' }],
        },
      ],
    });
    const r = await relayLogin(
      t.base,
      { username: 'eve@c.test', password: 'pw' },
      { clientId: 'customer-c', secret: 'secret-c', serverId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' },
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(decodeJwt(r.body.access_token).aud, 'https://c.example');
  });

  test('seeding again keeps what the CLI changed, and updates the rest from the file', async () => {
    const customer = (over = {}) => ({
      id: 'customer-d',
      name: 'Customer D',
      license: { status: 'active', expiresAt: null, maxSessions: 1, leaseGracePeriodSeconds: 600 },
      client: { clientId: 'customer-d', clientSecret: 'secret-d', audience: 'https://d.example', offlineLogin: true },
      accounts: [{ email: 'dave@d.test', password: 'pw' }],
      ...over,
    });
    await admin.seed(t.server.pool, { customers: [customer()] });

    const expiry = new Date('2030-01-01T00:00:00.000Z');
    await admin.suspendLicense(t.server.pool, 'customer-d');
    await admin.setLicenseExpiry(t.server.pool, 'customer-d', expiry);
    await admin.setLeaseGrace(t.server.pool, 'customer-d', 60);
    await admin.setOfflineLogin(t.server.pool, 'customer-d', false);

    await admin.seed(t.server.pool, {
      customers: [
        customer({
          name: 'Customer D renamed',
          license: { status: 'active', expiresAt: null, maxSessions: 3, leaseGracePeriodSeconds: 600 },
          client: { clientId: 'customer-d', clientSecret: 'secret-d2', audience: 'https://d2.example', offlineLogin: true },
        }),
      ],
    });

    const license = await repo.findLicenseByCustomer(t.server.pool, 'customer-d');
    assert.equal(license.status, 'suspended');
    assert.equal(license.expiresAt.toISOString(), expiry.toISOString());
    assert.equal(license.leaseGraceSeconds, 60);
    assert.equal(license.maxSessions, 3);
    const client = await repo.findClientByCustomer(t.server.pool, 'customer-d');
    assert.equal(client.offlineLogin, false);
    assert.equal(client.audience, 'https://d2.example');
    const [row] = await t.server.pool.query('SELECT name FROM customers WHERE id = ?', ['customer-d']);
    assert.equal(row.name, 'Customer D renamed');
  });
});
