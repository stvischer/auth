// Specs: license-validation (lease, account sync), offline-fallback (journal reconciliation),
// server-integration (back-channel logout tokens) from the license server's side.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import * as admin from '../src/admin.js';
import * as repo from '../src/repository.js';
import { decodeJwt, freePort, relayLogin, SERVER_A1, SERVER_A2, SERVER_B1, skipWithoutDb, startLicenseServer, syncRequest, waitFor } from './helpers.js';

describe('license lease', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('lease for an active license: signed, status active, expires after the grace period', async () => {
    const r = await syncRequest(t.base, 'GET', '/sync/lease');
    assert.equal(r.status, 200);
    const jwks = createLocalJWKSet(await (await fetch(`${t.base}/jwks`)).json());
    const { payload, protectedHeader } = await jwtVerify(r.body.lease, jwks, { issuer: t.base, audience: 'customer-a' });
    assert.equal(protectedHeader.typ, 'license-lease+jwt');
    assert.equal(payload.status, 'active');
    assert.equal(payload.srv, SERVER_A1);
    assert.equal(payload.customer_id, 'customer-a');
    assert.equal(payload.max_sessions, 1);
    assert.equal(payload.exp - payload.iat, 600, 'grace period from the seeded license');
    assert.equal(typeof payload.accounts_version, 'number');
  });

  test('lease for another customer: 403', async () => {
    const r = await syncRequest(t.base, 'GET', '/sync/lease?customer_id=customer-b');
    assert.equal(r.status, 403);
  });

  test('suspended license gets a lease with status suspended', async () => {
    await repo.setLicenseStatus(t.server.pool, 'customer-a', 'suspended');
    try {
      const r = await syncRequest(t.base, 'GET', '/sync/lease');
      assert.equal(decodeJwt(r.body.lease).status, 'suspended');
    } finally {
      await repo.setLicenseStatus(t.server.pool, 'customer-a', 'active');
    }
  });

  test('lease carries the offline login switch of the customer', async () => {
    const a = await syncRequest(t.base, 'GET', '/sync/lease');
    assert.equal(decodeJwt(a.body.lease).offline_login, true);
    const b = await syncRequest(t.base, 'GET', '/sync/lease', { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
    assert.equal(b.status, 200);
    assert.equal(decodeJwt(b.body.lease).offline_login, false);
    await repo.setCustomerOfflineLogin(t.server.pool, 'customer-b', true);
    try {
      const next = await syncRequest(t.base, 'GET', '/sync/lease', { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
      assert.equal(decodeJwt(next.body.lease).offline_login, true);
    } finally {
      await repo.setCustomerOfflineLogin(t.server.pool, 'customer-b', false);
    }
  });

  test('lease without client credentials: 401', async () => {
    const res = await fetch(`${t.base}/sync/lease`, { headers: { 'x-server-id': SERVER_A1 } });
    assert.equal(res.status, 401);
  });
});

describe('account sync', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('incremental sync returns only changed linked accounts, without hashes', async () => {
    await relayLogin(t.base, { username: 'alice@a.test' }, { serverId: SERVER_A1 });
    await relayLogin(t.base, { username: 'bob@a.test' }, { serverId: SERVER_A1 });
    const full = await syncRequest(t.base, 'GET', '/sync/accounts?since=0');
    assert.equal(full.status, 200);
    assert.deepEqual(full.body.accounts.map((a) => a.email).sort(), ['alice@a.test', 'bob@a.test']);
    const since = full.body.version;
    await admin.changePassword(t.server.pool, 'alice@a.test', 'new-password');
    await admin.setAccountDisabled(t.server.pool, 'bob@a.test', true);
    const inc = await syncRequest(t.base, 'GET', `/sync/accounts?since=${since}`);
    assert.equal(inc.body.accounts.length, 2);
    const alice = inc.body.accounts.find((a) => a.email === 'alice@a.test');
    assert.equal(alice.credentials_version, 2);
    assert.equal(inc.body.accounts.find((a) => a.email === 'bob@a.test').disabled, true);
    assert.ok(inc.body.version > since);
    const text = JSON.stringify(inc.body);
    assert.doesNotMatch(text, /argon2|password/i);
    const none = await syncRequest(t.base, 'GET', `/sync/accounts?since=${inc.body.version}`);
    assert.deepEqual(none.body.accounts, []);
  });

  test('accounts of other servers are not returned', async () => {
    await admin.addAccount(t.server.pool, { customerId: 'customer-a', email: 'frank@a.test', password: 'pw' });
    await relayLogin(t.base, { username: 'frank@a.test', password: 'pw' }, { serverId: SERVER_A2 });
    const r = await syncRequest(t.base, 'GET', '/sync/accounts?since=0', { serverId: SERVER_A1 });
    assert.ok(!r.body.accounts.some((a) => a.email === 'frank@a.test'));
    const other = await syncRequest(t.base, 'GET', '/sync/accounts?since=0', { serverId: SERVER_A2 });
    assert.ok(other.body.accounts.some((a) => a.email === 'frank@a.test'));
  });

  test('offline login not enabled: 403', async () => {
    const r = await syncRequest(t.base, 'GET', '/sync/accounts?since=0', { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
    assert.equal(r.status, 403);
  });
});

describe('offline journal', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer({ options: { offlineAlerts: { longSeconds: 60, repeatedCount: 2, repeatedWindowSeconds: 3600 } } });
  });
  after(() => t?.stop());

  test('journal upload stores the entries', async () => {
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    const bob = await repo.findAccountByEmail(t.server.pool, 'bob@a.test');
    const at = (s) => new Date(Date.now() - s * 1000).toISOString();
    const events = [
      { type: 'login', sub: alice.id, sid: 'off-1', at: at(50) },
      { type: 'login', sub: bob.id, sid: 'off-2', at: at(40) },
      { type: 'login', sub: alice.id, sid: 'off-3', at: at(30) },
    ];
    const r = await syncRequest(t.base, 'POST', '/sync/offline-events', { body: { events } });
    assert.equal(r.status, 200);
    assert.equal(r.body.accepted, 3);
    const stored = await repo.offlineEventsForServer(t.server.pool, SERVER_A1);
    assert.equal(stored.length, 3);
    const again = await syncRequest(t.base, 'POST', '/sync/offline-events', { body: { events } });
    assert.equal(again.body.accepted, 0, 'uploads are idempotent');
  });

  test('offline login newer than a central session revokes the central session (superseded)', async () => {
    const revoked = [];
    const off = t.server.onSessionRevoked((e) => revoked.push(e));
    try {
      const login = await relayLogin(t.base, { username: 'bob@a.test' });
      const sid = decodeJwt(login.body.access_token).sid;
      const bob = await repo.findAccountByEmail(t.server.pool, 'bob@a.test');
      const r = await syncRequest(t.base, 'POST', '/sync/offline-events', {
        body: { events: [{ type: 'login', sub: bob.id, sid: 'off-newer', at: new Date(Date.now() + 1000).toISOString() }] },
      });
      assert.deepEqual(r.body.revokeOffline, []);
      assert.equal((await repo.findSession(t.server.pool, sid)).revokedReason, 'superseded');
      await waitFor(() => revoked.some((e) => e.sid === sid && e.reason === 'superseded'));
    } finally {
      off();
    }
  });

  test('central login newer than the offline one: the offline session must end', async () => {
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    const offlineAt = new Date(Date.now() - 10_000).toISOString();
    await relayLogin(t.base, { username: 'alice@a.test' });
    const r = await syncRequest(t.base, 'POST', '/sync/offline-events', {
      body: { events: [{ type: 'login', sub: alice.id, sid: 'off-older', at: offlineAt }] },
    });
    assert.deepEqual(r.body.revokeOffline, ['off-older']);
  });

  test('events for accounts of other customers are ignored', async () => {
    const carol = await repo.findAccountByEmail(t.server.pool, 'carol@b.test');
    const login = await relayLogin(t.base, { username: 'carol@b.test' }, { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
    const r = await syncRequest(t.base, 'POST', '/sync/offline-events', {
      body: { events: [{ type: 'login', sub: carol.id, sid: 'x', at: new Date(Date.now() + 5000).toISOString() }] },
    });
    assert.equal(r.body.accepted, 0);
    assert.equal((await repo.findSession(t.server.pool, decodeJwt(login.body.access_token).sid)).status, 'active');
  });

  test('malformed journal: 400', async () => {
    const r = await syncRequest(t.base, 'POST', '/sync/offline-events', { body: { events: [{ type: 'party' }] } });
    assert.equal(r.status, 400);
  });

  test('long and repeated offline periods raise alerts', async () => {
    const period = (startSecondsAgo, endSecondsAgo) => ({
      events: [],
      offlineSince: new Date(Date.now() - startSecondsAgo * 1000).toISOString(),
      onlineAt: new Date(Date.now() - endSecondsAgo * 1000).toISOString(),
    });
    await syncRequest(t.base, 'POST', '/sync/offline-events', { body: period(600, 0) });
    assert.ok(t.alerts.some((a) => a.type === 'long_offline_period' && a.seconds >= 600));
    await syncRequest(t.base, 'POST', '/sync/offline-events', { body: period(30, 20) });
    assert.ok(t.alerts.some((a) => a.type === 'repeated_offline_periods' && a.count >= 2));
  });
});

describe('back-channel delivery', { skip: skipWithoutDb }, () => {
  test('signed logout token reaches the customer back-channel; failures retry with backoff and alert', async () => {
    const received = [];
    let failuresLeft = 2;
    const port = await freePort();
    const receiver = http.createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      if (failuresLeft-- > 0) {
        res.writeHead(503).end();
        return;
      }
      received.push(new URLSearchParams(body).get('logout_token'));
      res.writeHead(200).end();
    });
    await new Promise((r) => receiver.listen(port, '127.0.0.1', r));
    const t = await startLicenseServer({ backchannel: `http://127.0.0.1:${port}/auth/backchannel-logout` });
    try {
      const s1 = await relayLogin(t.base);
      const sid1 = decodeJwt(s1.body.access_token).sid;
      await relayLogin(t.base);
      await waitFor(() => received.length === 1, { timeout: 5000 });
      const jwks = createLocalJWKSet(await (await fetch(`${t.base}/jwks`)).json());
      const { payload } = await jwtVerify(received[0], jwks, { issuer: t.base, audience: 'customer-a' });
      assert.equal(decodeProtectedHeader(received[0]).typ, 'logout+jwt');
      assert.equal(payload.sid, sid1);
      assert.equal(payload.reason, 'superseded');
      assert.ok(payload.events['http://schemas.openid.net/event/backchannel-logout']);
      const [row] = await t.server.pool.query('SELECT * FROM outbox ORDER BY id DESC LIMIT 1');
      assert.equal(row.attempts, 3);
      assert.ok(row.delivered_at);
    } finally {
      await t.stop();
      receiver.close();
    }
  });

  test('repeated failure alerts, then gives up', async () => {
    const t = await startLicenseServer({ backchannel: 'http://127.0.0.1:9/auth/backchannel-logout' });
    try {
      await relayLogin(t.base);
      await relayLogin(t.base);
      await waitFor(() => t.alerts.some((a) => a.type === 'backchannel_gave_up'), { timeout: 8000 });
      assert.ok(t.alerts.some((a) => a.type === 'backchannel_failing'));
    } finally {
      await t.stop();
    }
  });
});
