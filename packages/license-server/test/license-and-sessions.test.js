// Specs: license-validation (login, refresh, invalidation, max_sessions) and
// single-session-enforcement (last login wins, atomicity, events after commit, logout).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as admin from '../src/admin.js';
import * as repo from '../src/repository.js';
import { decodeJwt, refresh, relayLogin, SERVER_B1, skipWithoutDb, startLicenseServer, syncRequest, waitFor } from './helpers.js';

describe('license validation', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('valid license: login succeeds', async () => {
    assert.equal((await relayLogin(t.base)).status, 200);
  });

  test('wrong customer: no tokens', async () => {
    const r = await relayLogin(t.base, { username: 'alice@a.test' }, { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 });
    assert.equal(r.body.access_token, undefined);
  });

  test('expired license: login fails with a license error, no session created', async () => {
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    await repo.setLicenseExpiry(t.server.pool, 'customer-a', new Date(Date.now() - 1000));
    try {
      const before = (await repo.activeSessionsForAccount(t.server.pool, alice.id)).length;
      const r = await relayLogin(t.base);
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'license_invalid');
      assert.match(r.body.error_description, /license is not valid/i);
      assert.equal((await repo.activeSessionsForAccount(t.server.pool, alice.id)).length, before);
    } finally {
      await repo.setLicenseExpiry(t.server.pool, 'customer-a', null);
    }
  });

  test('license suspended during a session: refresh is invalid_grant and the session is revoked', async () => {
    const login = await relayLogin(t.base, { username: 'bob@a.test' });
    const sid = decodeJwt(login.body.access_token).sid;
    await repo.setLicenseStatus(t.server.pool, 'customer-a', 'suspended');
    try {
      const r = await refresh(t.base, login.body.refresh_token);
      assert.equal(r.body.error, 'invalid_grant');
      const s = await repo.findSession(t.server.pool, sid);
      assert.equal(s.status, 'revoked');
      assert.equal(s.revokedReason, 'license_invalid');
    } finally {
      await repo.setLicenseStatus(t.server.pool, 'customer-a', 'active');
    }
  });

  test('operator suspends a license: every session revoked with license_invalid events', async () => {
    const events = [];
    const off = t.server.onSessionRevoked((e) => events.push(e));
    const alice = await relayLogin(t.base);
    const bob = await relayLogin(t.base, { username: 'bob@a.test' });
    const sids = [alice, bob].map((r) => decodeJwt(r.body.access_token).sid);
    await admin.suspendLicense(t.server.pool, 'customer-a');
    t.server.outbox.wake();
    try {
      await waitFor(() => sids.every((sid) => events.some((e) => e.sid === sid && e.reason === 'license_invalid')));
      for (const sid of sids) assert.equal((await repo.findSession(t.server.pool, sid)).revokedReason, 'license_invalid');
    } finally {
      off();
      await admin.resumeLicense(t.server.pool, 'customer-a');
    }
  });

  test('default max_sessions is 1', async () => {
    await admin.seed(t.server.pool, { customers: [{ id: 'customer-m', client: { clientId: 'm', clientSecret: 's', audience: 'https://m.example' } }] });
    const license = await repo.findLicenseByCustomer(t.server.pool, 'customer-m');
    assert.equal(license.maxSessions, 1);
  });
});

describe('single session', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('second login supersedes the first; refresh of the first fails', async () => {
    const s1 = await relayLogin(t.base);
    const s2 = await relayLogin(t.base);
    const sid1 = decodeJwt(s1.body.access_token).sid;
    const sid2 = decodeJwt(s2.body.access_token).sid;
    assert.notEqual(sid1, sid2);
    const old = await repo.findSession(t.server.pool, sid1);
    assert.equal(old.status, 'revoked');
    assert.equal(old.revokedReason, 'superseded');
    const r = await refresh(t.base, s1.body.refresh_token);
    assert.equal(r.body.error, 'invalid_grant');
    assert.equal((await refresh(t.base, s2.body.refresh_token)).status, 200);
  });

  test('concurrent logins leave exactly one active session', async () => {
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    const results = await Promise.all(Array.from({ length: 6 }, () => relayLogin(t.base)));
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    const active = await repo.activeSessionsForAccount(t.server.pool, alice.id);
    assert.equal(active.length, 1);
    const sids = results.map((r) => decodeJwt(r.body.access_token).sid);
    for (const sid of sids.filter((s) => s !== active[0].id)) {
      assert.equal((await repo.findSession(t.server.pool, sid)).revokedReason, 'superseded');
    }
  });

  test('exactly one session.revoked event per revoked session, after commit', async () => {
    const events = [];
    const off = t.server.onSessionRevoked((e) => events.push(e));
    try {
      const s1 = await relayLogin(t.base, { username: 'bob@a.test' });
      const sid1 = decodeJwt(s1.body.access_token).sid;
      await relayLogin(t.base, { username: 'bob@a.test' });
      await waitFor(() => events.some((e) => e.sid === sid1));
      await new Promise((r) => setTimeout(r, 300));
      const mine = events.filter((e) => e.sid === sid1);
      assert.equal(mine.length, 1);
      assert.equal(mine[0].reason, 'superseded');
      assert.equal(typeof mine[0].sub, 'string');
      // Published only after the revocation was committed.
      assert.equal((await repo.findSession(t.server.pool, sid1)).status, 'revoked');
    } finally {
      off();
    }
  });

  test('explicit logout revokes with reason logout and invalidates the refresh token', async () => {
    const events = [];
    const off = t.server.onSessionRevoked((e) => events.push(e));
    try {
      const login = await relayLogin(t.base);
      const sid = decodeJwt(login.body.access_token).sid;
      const r = await syncRequest(t.base, 'POST', '/session/logout', { body: { refresh_token: login.body.refresh_token } });
      assert.deepEqual(r.body, { revoked: true });
      assert.equal((await repo.findSession(t.server.pool, sid)).revokedReason, 'logout');
      assert.equal((await refresh(t.base, login.body.refresh_token)).body.error, 'invalid_grant');
      await waitFor(() => events.some((e) => e.sid === sid && e.reason === 'logout'));
    } finally {
      off();
    }
  });

  test('logout by sid of another customer has no effect', async () => {
    const login = await relayLogin(t.base);
    const sid = decodeJwt(login.body.access_token).sid;
    const r = await syncRequest(t.base, 'POST', '/session/logout', {
      clientId: 'customer-b',
      secret: 'secret-b',
      serverId: SERVER_B1,
      body: { sid },
    });
    assert.deepEqual(r.body, { revoked: false });
    assert.equal((await repo.findSession(t.server.pool, sid)).status, 'active');
  });

  test('max_sessions 2 keeps the two newest sessions', async () => {
    await repo.upsertLicense(t.server.pool, { id: 'customer-b-license', customerId: 'customer-b', maxSessions: 2, leaseGraceSeconds: 600 });
    const opts = { clientId: 'customer-b', secret: 'secret-b', serverId: SERVER_B1 };
    const r = [];
    for (let i = 0; i < 3; i++) r.push(await relayLogin(t.base, { username: 'carol@b.test' }, opts));
    const sids = r.map((x) => decodeJwt(x.body.access_token).sid);
    assert.equal((await repo.findSession(t.server.pool, sids[0])).status, 'revoked');
    assert.equal((await repo.findSession(t.server.pool, sids[1])).status, 'active');
    assert.equal((await repo.findSession(t.server.pool, sids[2])).status, 'active');
  });
});
