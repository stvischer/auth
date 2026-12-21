// End-to-end (tasks 10.1–10.6): real license server + MariaDB, real auth server, auth clients in Node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionRevoked } from '@stvischer/auth-client';
import { skipWithoutDb, sleep, startE2E, waitFor } from './harness.mjs';

const opts = { skip: skipWithoutDb, timeout: 60000 };

test('10.1 second login displaces the first: forcedLogout(superseded) within 2 s, old token gets 401 session_revoked', opts, async () => {
  const env = await startE2E();
  try {
    const a = env.client();
    await a.login();
    const tokenA = await a.getAccessToken();
    await waitFor(() => a.seen('connection').some((c) => c.state === 'open') && env.customer.auth.internals.hub.connectionCount(a.sid) === 1, {
      what: 'A subscribed',
    });
    assert.equal((await env.api(tokenA)).status, 200);

    const b = env.client();
    const started = Date.now();
    await b.login();
    await waitFor(() => a.seen('forcedLogout').length === 1, { timeout: 2000, what: 'forcedLogout at A within 2 s' });
    assert.ok(Date.now() - started < 2000);
    assert.equal(a.seen('forcedLogout')[0].reason, 'superseded');
    assert.equal(a.isAuthenticated, false);

    const r = await env.api(tokenA);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'session_revoked');
    assert.equal((await b.fetch('/api/whoami')).status, 200);
  } finally {
    await env.stop();
  }
});

test('10.2 WebSocket blocked: A is still logged out on its next request, or on its next refresh', opts, async () => {
  const env = await startE2E();
  try {
    const viaRequest = env.client({ sessionEvents: false });
    await viaRequest.login();
    await env.client().login(); // displaces it
    await assert.rejects(viaRequest.fetch('/api/whoami'), (e) => e instanceof SessionRevoked && e.reason === 'superseded');
    assert.deepEqual(
      viaRequest.seen('forcedLogout').map((p) => p.reason),
      ['superseded'],
    );

    // Refresh path: the license server answers invalid_grant for the superseded session.
    const viaRefresh = env.client({ sessionEvents: false, username: 'bob@a.test' });
    await viaRefresh.login();
    await env.client({ username: 'bob@a.test' }).login();
    await sleep(300); // back-channel delivered; the client still holds its old token
    // Force the refresh path: the API treats the token as expired, so the client refreshes.
    env.customer.rejected.add(await viaRefresh.getAccessToken());
    await assert.rejects(viaRefresh.fetch('/api/whoami'), SessionRevoked);
    assert.equal(viaRefresh.seen('forcedLogout').length, 1);
    assert.equal(viaRefresh.isAuthenticated, false);
  } finally {
    await env.stop();
  }
});

test('10.3 + 10.4 license server down: continuation, offline login displaces, modeChanged; unknown users cannot log in offline', opts, async () => {
  const env = await startE2E({ ls: { accessTokenTtlSeconds: 2 }, clientOptions: { refreshSkewSeconds: 1 } });
  try {
    const a = env.client();
    await a.login();
    const sidA = a.sid;
    await waitFor(() => env.customer.auth.internals.hub.connectionCount(sidA) === 1, { what: 'A subscribed' });

    await env.stopLicenseServer();
    await env.waitMode('offline');
    await waitFor(() => a.seen('modeChanged').some((m) => m.mode === 'offline'), { what: 'modeChanged(offline) at A' });
    // The 2 s central token runs out; A keeps working with offline tokens, no user interaction.
    await sleep(2500);
    assert.equal((await a.fetch('/api/whoami')).status, 200);
    assert.equal(a.sid, sidA);
    assert.ok(a.seen('tokenRefreshed').length >= 1);

    // 10.4: bob never logged in at this server, so he can't log in while it is offline.
    const bob = env.client({ username: 'bob@a.test' });
    await assert.rejects(bob.login(), /503/);
    assert.equal(bob.isAuthenticated, false);

    // B logs in offline with alice's credentials: A is displaced.
    const b = env.client();
    await b.login();
    assert.equal(b.mode, 'offline');
    assert.ok(b.sid.startsWith('off_'));
    await waitFor(() => a.seen('forcedLogout').length === 1, { what: 'A displaced offline' });
    assert.equal(a.seen('forcedLogout')[0].reason, 'superseded');
    assert.equal((await b.fetch('/api/whoami')).status, 200);

    // 10.4 continued: after one online login, bob can log in offline too.
    await env.startLicenseServer();
    await env.waitMode('online');
    const bobOnline = env.client({ username: 'bob@a.test' });
    await bobOnline.login();
    await env.stopLicenseServer();
    await env.waitMode('offline');
    const bobOffline = env.client({ username: 'bob@a.test' });
    await bobOffline.login();
    assert.ok(bobOffline.sid.startsWith('off_'));
  } finally {
    await env.stop();
  }
});

test(
  '10.5 license server back: journal uploaded, continued session refreshes centrally, offline-login session gets reauthRequired after the grace time',
  opts,
  async () => {
    const env = await startE2E({
      ls: { accessTokenTtlSeconds: 2 },
      auth: { reauthGraceSeconds: 1 },
      clientOptions: { refreshSkewSeconds: 1 },
    });
    try {
      const continued = env.client(); // alice: online login, continues offline
      await continued.login();
      const sid = continued.sid;
      await env.stopLicenseServer();
      await env.waitMode('offline');
      await sleep(2500);
      assert.equal((await continued.fetch('/api/whoami')).status, 200);

      const offlineOnly = env.client({ username: 'bob@a.test' });
      // bob needs one online login first (10.4); do it, then go offline again.
      await env.startLicenseServer();
      await env.waitMode('online');
      const bobOnce = env.client({ username: 'bob@a.test' });
      await bobOnce.login();
      await bobOnce.logout();
      await env.stopLicenseServer();
      await env.waitMode('offline');
      await offlineOnly.login();
      assert.ok(offlineOnly.sid.startsWith('off_'));
      await waitFor(() => env.customer.auth.status().journalPending > 0, { what: 'journal entries' });

      await env.startLicenseServer();
      await env.waitMode('online');
      await waitFor(() => env.customer.auth.status().journalPending === 0, { what: 'journal uploaded', timeout: 10000 });
      const [{ n }] = await env.query('SELECT COUNT(*) AS n FROM offline_events');
      assert.ok(Number(n) >= 1, 'offline events stored at the license server');

      // The continued session goes back to central refresh and stays the same session.
      await waitFor(() => continued.seen('modeChanged').some((m) => m.mode === 'online'), { what: 'modeChanged(online)' });
      const refreshesBefore = continued.seen('tokenRefreshed').length;
      await waitFor(() => continued.seen('tokenRefreshed').length > refreshesBefore, { what: 'central refresh', timeout: 6000 });
      assert.equal(continued.sid, sid);
      assert.equal((await continued.fetch('/api/whoami')).status, 200);
      assert.equal(continued.seen('reauthRequired').length, 0);

      // The offline-login session must sign in again after the grace time.
      await waitFor(() => offlineOnly.seen('reauthRequired').length === 1, { what: 'reauthRequired', timeout: 8000 });
      assert.equal(offlineOnly.seen('forcedLogout').length, 0);
      assert.equal(offlineOnly.isAuthenticated, false);
    } finally {
      await env.stop();
    }
  },
);

test('10.6 an outage longer than the lease stops offline operation with license_unavailable', opts, async () => {
  const env = await startE2E({
    license: { leaseGracePeriodSeconds: 3 },
    auth: { leaseFetchIntervalSeconds: 1, offlineTokenTtlSeconds: 1 },
    ls: { accessTokenTtlSeconds: 1 },
    clientOptions: { refreshSkewSeconds: 0 },
  });
  try {
    const a = env.client();
    await a.login();
    await env.stopLicenseServer();
    await env.waitMode('offline');
    await sleep(1200);
    assert.equal((await a.fetch('/api/whoami')).status, 200, 'still inside the lease');
    await waitFor(() => !env.customer.auth.internals.lease.valid(), { what: 'lease expired', timeout: 8000 });
    await sleep(1200); // the last offline token runs out too
    await assert.rejects(a.fetch('/api/whoami'), (e) => e.code === 'license_unavailable');
    assert.equal(a.isAuthenticated, true, 'the session is kept for when the license server returns');
    // New offline logins are refused as well.
    await assert.rejects(env.client().login(), (e) => e.code === 'license_unavailable');
  } finally {
    await env.stop();
  }
});
