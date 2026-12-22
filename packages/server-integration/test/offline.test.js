// Spec offline-fallback: outage detection, lease, continuation, offline login, offline single
// session, reconciliation and restart while offline (task 8.9).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeLicenseServer } from './fake-license-server.js';
import {
  api,
  connectWs,
  exchange,
  goOffline,
  goOnline,
  leaseReady,
  login,
  newClient,
  offlineToken,
  openForm,
  postJson,
  sleep,
  startStack,
  submitForm,
  waitFor,
} from './helpers.js';

const STORE = { offlineLogin: true, offlineStoreKey: 'offline-store-key-0123456789' };

async function setup(options = {}) {
  const fake = await startFakeLicenseServer();
  fake.addAccount('alice@a.test', 'sandbox');
  fake.addAccount('bob@a.test', 'sandbox');
  const stack = await startStack({ fake, options: { ...STORE, ...options } });
  await leaseReady(stack);
  return stack;
}

/** Logs in through the form while offline. */
async function offlineLogin(stack, username, password = 'sandbox') {
  const client = await newClient();
  const r = await submitForm(stack, await openForm(stack, client), username, password);
  if (!r.code) return { ...r, client };
  const { body } = await exchange(stack, client, r.code);
  return { ...r, client, tokens: body };
}

describe('outage detection', () => {
  test('three failed checks switch to offline; status and clients see it; clients cannot force it', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack);
      const r = await offlineToken(stack, client, tokens.access_token);
      assert.equal(r.status, 409);
      assert.equal(r.body.error, 'central_available');
      await goOffline(stack);
      const status = await (await fetch(`${stack.base}/auth/status`)).json();
      assert.equal(status.mode, 'offline');
      assert.ok(status.offlineSince);
      await goOnline(stack);
    } finally {
      await stack.stop();
    }
  });

  test('first start without the license server: starts, goes offline, offline ops fail with license_unavailable', async () => {
    const fake = await startFakeLicenseServer();
    fake.setDown(true);
    const stack = await startStack({ fake, options: STORE });
    try {
      await waitFor(() => stack.auth.mode === 'offline');
      fake.addAccount('alice@a.test', 'sandbox');
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.equal(r.error, 'license_unavailable');
      const token = await fake.accessToken({ ofk: 'x'.repeat(43) });
      const ot = await postJson(stack, '/auth/offline/token', { access_token: token, proof: 'x' });
      assert.equal(ot.status, 503);
      assert.equal(ot.body.error, 'license_unavailable');
    } finally {
      await stack.stop();
    }
  });
});

describe('license lease', () => {
  test('lease fetched, persisted, and future iat refused', async () => {
    const stack = await setup();
    try {
      const s = stack.auth.status().lease;
      assert.equal(s.status, 'active');
      assert.equal(s.valid, true);
      stack.fake.setLease({ iat: Math.floor(Date.now() / 1000) + 3600 });
      await assert.rejects(() => stack.auth.internals.lease.fetch(), /future/);
      assert.equal(stack.auth.status().lease.valid, true, 'the old lease stays');
    } finally {
      await stack.stop();
    }
  });

  test('expired lease: offline token and login fail with 503 license_unavailable', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack);
      stack.fake.setLease({ grace: 1 });
      await stack.auth.internals.lease.fetch();
      await goOffline(stack);
      await sleep(1100);
      const r = await offlineToken(stack, client, tokens.access_token);
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'license_unavailable');
      assert.equal((await offlineLogin(stack, 'alice@a.test')).error, 'license_unavailable');
    } finally {
      await stack.stop();
    }
  });

  test('suspended license: offline operation refused even later', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack);
      stack.fake.setLease({ status: 'suspended' });
      await stack.auth.internals.lease.fetch();
      await goOffline(stack);
      const r = await offlineToken(stack, client, tokens.access_token);
      assert.equal(r.body.error, 'license_unavailable');
    } finally {
      await stack.stop();
    }
  });
});

describe('continuation of existing sessions', () => {
  test('refresh answers central_unavailable; offline token keeps API requests working', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack);
      await goOffline(stack);
      const refresh = await postJson(stack, '/auth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
      assert.equal(refresh.status, 503);
      assert.equal(refresh.body.error, 'central_unavailable');
      const r = await offlineToken(stack, client, tokens.access_token);
      assert.equal(r.status, 200);
      const who = await api(stack, r.body.access_token);
      assert.equal(who.status, 200);
      assert.deepEqual(who.body.amr, ['offline']);
      assert.equal(who.body.iss, stack.publicUrl);
      assert.equal(who.body.sid, JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url')).sid);
      // Renewal with the offline token itself works too.
      const again = await offlineToken(stack, client, tokens.access_token);
      assert.equal(again.status, 200);
    } finally {
      await stack.stop();
    }
  });

  test('stolen token with another key: 401, no token', async () => {
    const stack = await setup();
    try {
      const { tokens } = await login(stack);
      await goOffline(stack);
      const thief = await newClient();
      const r = await offlineToken(stack, thief, tokens.access_token);
      assert.equal(r.status, 401);
      assert.equal(r.body.access_token, undefined);
    } finally {
      await stack.stop();
    }
  });

  test('replayed or stale proof is refused', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack);
      await goOffline(stack);
      const ok = await offlineToken(stack, client, tokens.access_token, { jti: 'same' });
      assert.equal(ok.status, 200);
      const replay = await offlineToken(stack, client, tokens.access_token, { jti: 'same' });
      assert.equal(replay.status, 401);
      const stale = await offlineToken(stack, client, tokens.access_token, { iat: Math.floor(Date.now() / 1000) - 600 });
      assert.equal(stale.status, 401);
    } finally {
      await stack.stop();
    }
  });

  test('session too old: reauth_required', async () => {
    const stack = await setup({ offlineSessionMaxAgeSeconds: 1 });
    try {
      const { client, tokens } = await login(stack);
      await goOffline(stack);
      await sleep(1200);
      const r = await offlineToken(stack, client, tokens.access_token);
      assert.equal(r.body.error, 'reauth_required');
    } finally {
      await stack.stop();
    }
  });

  test('restart while offline: lease and JWKS from disk, tokens still accepted', async () => {
    const stack = await setup();
    const { client, tokens } = await login(stack);
    await goOffline(stack);
    await stack.stop({ keepFake: true });
    const restarted = await startStack({ fake: stack.fake, stateDir: stack.stateDir, options: STORE });
    try {
      assert.equal(restarted.auth.mode, 'offline', 'starts offline from saved state');
      assert.equal(restarted.auth.status().lease.valid, true);
      const r = await offlineToken(restarted, client, tokens.access_token);
      assert.equal(r.status, 200);
      assert.equal((await api(restarted, tokens.access_token)).status, 200, 'central token validates from the cached JWKS');
    } finally {
      await restarted.stop();
    }
  });
});

describe('offline login', () => {
  test('stored user logs in offline and can use the application', async () => {
    const stack = await setup();
    try {
      await login(stack, 'alice@a.test');
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.ok(r.tokens?.access_token, r.html);
      assert.equal(r.tokens.mode, 'offline');
      assert.equal(r.tokens.refresh_token, undefined);
      const who = await api(stack, r.tokens.access_token);
      assert.equal(who.status, 200);
      assert.equal(who.body.offline_login, true);
      assert.ok(who.body.license_id);
      // Offline-login sessions renew through the offline endpoint with their own token.
      const renewed = await offlineToken(stack, r.client, r.tokens.access_token);
      assert.equal(renewed.status, 200);
    } finally {
      await stack.stop();
    }
  });

  test('user never logged in here: error saying the first login needs the license server', async () => {
    const stack = await setup();
    try {
      await goOffline(stack);
      const r = await offlineLogin(stack, 'bob@a.test');
      assert.equal(r.code, null);
      assert.match(r.html, /first sign-in on this server needs the central login service/);
    } finally {
      await stack.stop();
    }
  });

  test('disabled account or central password change before the last sync: offline login fails', async () => {
    const stack = await setup();
    try {
      await login(stack, 'alice@a.test');
      await login(stack, 'bob@a.test');
      stack.fake.disable('bob@a.test');
      stack.fake.changePassword('alice@a.test', 'changed');
      await stack.auth.internals.maintenance(true);
      await goOffline(stack);
      assert.equal((await offlineLogin(stack, 'bob@a.test')).code, null);
      assert.equal((await offlineLogin(stack, 'alice@a.test', 'sandbox')).code, null);
      assert.equal((await offlineLogin(stack, 'alice@a.test', 'changed')).code, null);
    } finally {
      await stack.stop();
    }
  });

  test('offline login disabled: central_login_unavailable, continuation still works', async () => {
    const fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    const stack = await startStack({ fake });
    try {
      await leaseReady(stack);
      const { client, tokens } = await login(stack);
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.equal(r.error, 'central_login_unavailable');
      assert.equal((await offlineToken(stack, client, tokens.access_token)).status, 200);
    } finally {
      await stack.stop();
    }
  });
});

describe('single session while offline', () => {
  test('offline login displaces the continued session: WS message, 401 session_revoked', async () => {
    const stack = await setup();
    try {
      const { client, tokens } = await login(stack, 'alice@a.test');
      await goOffline(stack);
      const continued = await offlineToken(stack, client, tokens.access_token);
      const ws = connectWs(stack);
      await ws.auth(continued.body.access_token);
      await waitFor(() => ws.messages.length);
      const second = await offlineLogin(stack, 'alice@a.test');
      assert.ok(second.tokens);
      const closed = await ws.closed;
      assert.equal(closed.code, 4001);
      assert.equal(ws.messages.at(-1).type, 'session.revoked');
      assert.equal(ws.messages.at(-1).reason, 'superseded');
      const r = await api(stack, continued.body.access_token);
      assert.equal(r.body.error, 'session_revoked');
      // The central token can't continue either.
      assert.equal((await offlineToken(stack, client, tokens.access_token)).body.error, 'session_revoked');
      assert.equal((await api(stack, second.tokens.access_token)).status, 200);
    } finally {
      await stack.stop();
    }
  });
});

describe('reconciliation after recovery', () => {
  test('journal uploaded with the offline logins; revokeOffline answer applied', async () => {
    const stack = await setup();
    try {
      await login(stack, 'alice@a.test');
      await login(stack, 'bob@a.test');
      await goOffline(stack);
      const a = await offlineLogin(stack, 'alice@a.test');
      await offlineLogin(stack, 'bob@a.test');
      const a2 = await offlineLogin(stack, 'alice@a.test');
      const sidA2 = JSON.parse(Buffer.from(a2.tokens.access_token.split('.')[1], 'base64url')).sid;
      stack.fake.setRevokeOffline([sidA2]);
      await goOnline(stack);
      await waitFor(() => stack.fake.journal.length);
      const logins = stack.fake.journal[0].events.filter((e) => e.type === 'login');
      assert.equal(logins.length, 3);
      assert.ok(stack.fake.journal[0].offlineSince);
      await waitFor(async () => (await api(stack, a2.tokens.access_token)).body?.error === 'session_revoked');
      assert.ok(a.tokens);
    } finally {
      await stack.stop();
    }
  });

  test('continued session returns to central refresh; offline-login session gets reauth after the grace time', async () => {
    const stack = await setup({ reauthGraceSeconds: 0.6 });
    try {
      const { client, tokens } = await login(stack, 'alice@a.test');
      await login(stack, 'bob@a.test');
      await goOffline(stack);
      await offlineToken(stack, client, tokens.access_token);
      const bob = await offlineLogin(stack, 'bob@a.test');
      const ws = connectWs(stack);
      await ws.auth(bob.tokens.access_token);
      await waitFor(() => ws.messages.length);
      await goOnline(stack);
      // Continued session: 409 on the offline endpoint, central refresh works.
      assert.equal((await offlineToken(stack, client, tokens.access_token)).body.error, 'central_available');
      const refresh = await postJson(stack, '/auth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
      assert.equal(refresh.status, 200);
      // Offline-login session: renewals during the grace time, then reauth_required.
      const during = await offlineToken(stack, bob.client, bob.tokens.access_token);
      assert.equal(during.status, 200);
      await waitFor(() => ws.messages.some((m) => m.type === 'reauth_required'));
      const afterGrace = await offlineToken(stack, bob.client, bob.tokens.access_token);
      assert.equal(afterGrace.body.error, 'reauth_required');
      ws.ws.close();
    } finally {
      await stack.stop();
    }
  });

  test('restart during a later outage: no early reauth; the push comes after the next recovery and its grace time', async () => {
    const options = { ...STORE, reauthGraceSeconds: 0.6 };
    const stack = await setup({ reauthGraceSeconds: 0.6 });
    let restarted;
    try {
      await login(stack, 'bob@a.test');
      // An earlier outage and recovery leave a recovery time behind.
      await goOffline(stack);
      await goOnline(stack);
      await sleep(800);
      // Second outage: Bob logs in offline, then the customer server restarts while still offline.
      await goOffline(stack);
      const bob = await offlineLogin(stack, 'bob@a.test');
      assert.ok(bob.tokens?.access_token, bob.html);
      await stack.stop({ keepFake: true });
      restarted = await startStack({ fake: stack.fake, stateDir: stack.stateDir, options, port: Number(new URL(stack.base).port) });
      assert.equal(restarted.auth.mode, 'offline');
      const ws = connectWs(restarted);
      await ws.auth(bob.tokens.access_token);
      await waitFor(() => ws.messages.some((m) => m.type === 'subscribed'));
      // Longer than the grace time, still offline: no reauth, and renewal keeps working.
      await sleep(1000);
      assert.equal(
        ws.messages.some((m) => m.type === 'reauth_required'),
        false,
        'no reauth during the outage',
      );
      assert.equal((await offlineToken(restarted, bob.client, bob.tokens.access_token)).status, 200);
      // Recovery: the push arrives after the grace time.
      await goOnline(restarted);
      const recoveredAt = Date.now();
      await waitFor(() => ws.messages.some((m) => m.type === 'reauth_required'));
      assert.ok(Date.now() - recoveredAt >= 500, 'reauth waits for the grace time');
      ws.ws.close();
    } finally {
      await (restarted ?? stack).stop();
    }
  });
});

describe('central offline login switch', () => {
  const CONTRADICTION = /switched off for this customer at the license server: offline sign-in is disabled/;

  /** Like setup(), with the customer's central switch set at the fake license server first. */
  async function setupCentral(value, { leaseClaim = true } = {}) {
    const fake = await startFakeLicenseServer();
    fake.setOfflineLogin(value, { leaseClaim });
    fake.addAccount('alice@a.test', 'sandbox');
    fake.addAccount('bob@a.test', 'sandbox');
    const stack = await startStack({ fake, options: STORE });
    await leaseReady(stack);
    // The first maintenance run ends with the account sync; maintenance(true) is a no-op until then.
    await waitFor(() => stack.auth.status().centralOfflineLogin.source === 'sync');
    return stack;
  }
  const central = (stack) => stack.auth.status().centralOfflineLogin;
  const stored = async (stack) => (await stack.auth.internals.credentials.list()).length;

  test('local on, central off: nothing stored, offline login fails with central_login_unavailable, continuation works', async () => {
    const stack = await setupCentral(false);
    try {
      await waitFor(() => central(stack).value === false);
      const { client, tokens } = await login(stack, 'alice@a.test');
      assert.equal(await stored(stack), 0);
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.equal(r.error, 'central_login_unavailable');
      assert.equal((await offlineToken(stack, client, tokens.access_token)).status, 200);
    } finally {
      await stack.stop();
    }
  });

  test('both on: the lease claim is taken over and offline login works', async () => {
    const stack = await setupCentral(true);
    try {
      await waitFor(() => central(stack).source === 'lease' || central(stack).source === 'sync');
      assert.equal(central(stack).value, true);
      await login(stack, 'alice@a.test');
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.ok(r.tokens?.access_token, r.html);
    } finally {
      await stack.stop();
    }
  });

  test('status shows both switches', async () => {
    const stack = await setupCentral(false);
    try {
      await waitFor(() => central(stack).value === false);
      const status = await (await fetch(`${stack.base}/auth/status`)).json();
      assert.equal(status.offlineLogin, false);
      assert.equal(status.centralOfflineLogin.value, false);
      assert.ok(['lease', 'sync'].includes(status.centralOfflineLogin.source));
      assert.ok(Date.parse(status.centralOfflineLogin.at));
    } finally {
      await stack.stop();
    }
  });

  test('lease without the claim: unknown at first, off after the account sync answers 403', async () => {
    const stack = await setupCentral(false, { leaseClaim: false });
    try {
      assert.equal(stack.auth.internals.lease.claims.offline_login, undefined);
      await waitFor(() => central(stack).value === false);
      assert.equal(central(stack).source, 'sync');
      assert.equal(stack.auth.status().offlineLogin, false);
    } finally {
      await stack.stop();
    }
  });

  test('restart during an outage: the central switch stays off', async () => {
    // Without the lease claim, only the saved runtime state knows the switch after the restart.
    const stack = await setupCentral(false, { leaseClaim: false });
    await waitFor(() => central(stack).value === false);
    await goOffline(stack);
    await stack.stop({ keepFake: true });
    const restarted = await startStack({ fake: stack.fake, stateDir: stack.stateDir, options: STORE });
    try {
      assert.equal(restarted.auth.mode, 'offline');
      assert.equal(restarted.auth.status().centralOfflineLogin.value, false);
      assert.equal(restarted.auth.status().offlineLogin, false);
      const r = await offlineLogin(restarted, 'alice@a.test');
      assert.equal(r.error, 'central_login_unavailable');
    } finally {
      await restarted.stop();
    }
  });

  test('relay answer with offline_login false: the login works, nothing is stored for it', async () => {
    const stack = await setupCentral(true);
    try {
      await waitFor(() => central(stack).value === true);
      stack.fake.setOfflineLogin(false);
      const { tokens } = await login(stack, 'alice@a.test');
      assert.ok(tokens.access_token);
      assert.equal(await stored(stack), 0);
      assert.equal(central(stack).source, 'login');
    } finally {
      await stack.stop();
    }
  });

  test('switched off centrally while running: store empty after the next lease fetch, logged exactly once', async () => {
    const stack = await setupCentral(true);
    try {
      await waitFor(() => central(stack).value === true);
      await login(stack, 'alice@a.test');
      await login(stack, 'bob@a.test');
      assert.equal(await stored(stack), 2);
      stack.fake.setOfflineLogin(false);
      await stack.auth.internals.maintenance(true);
      assert.equal(central(stack).value, false);
      assert.equal(await stored(stack), 0);
      await stack.auth.internals.maintenance(true);
      assert.equal(stack.logs.filter((l) => CONTRADICTION.test(l)).length, 1);
      // A stored user from before cannot sign in offline.
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.equal(r.error, 'central_login_unavailable');
    } finally {
      await stack.stop();
    }
  });

  test('switched back on centrally: the next online login stores again, offline login works later', async () => {
    const stack = await setupCentral(false);
    try {
      await waitFor(() => central(stack).value === false);
      stack.fake.setOfflineLogin(true);
      await stack.auth.internals.maintenance(true);
      assert.equal(central(stack).value, true);
      await login(stack, 'alice@a.test');
      assert.equal(await stored(stack), 1);
      await goOffline(stack);
      const r = await offlineLogin(stack, 'alice@a.test');
      assert.ok(r.tokens?.access_token, r.html);
    } finally {
      await stack.stop();
    }
  });

  test('deleting fails: offline login stays off, the next signal deletes again', async () => {
    const stack = await setupCentral(true);
    try {
      await waitFor(() => central(stack).value === true);
      await login(stack, 'alice@a.test');
      const store = stack.auth.internals.credentials;
      const deleteAll = store.deleteAll;
      store.deleteAll = async () => {
        throw new Error('disk full');
      };
      stack.fake.setOfflineLogin(false);
      await stack.auth.internals.maintenance(true);
      assert.equal(await stored(stack), 1);
      assert.equal(stack.auth.status().offlineLogin, false);
      assert.ok(stack.logs.some((l) => /deleting stored credentials failed/.test(l)));
      store.deleteAll = deleteAll;
      await stack.auth.internals.maintenance(true);
      assert.equal(await stored(stack), 0);
      assert.equal(stack.logs.filter((l) => CONTRADICTION.test(l)).length, 1);
    } finally {
      await stack.stop();
    }
  });
});
