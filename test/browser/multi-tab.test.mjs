// Spec client-library in a real browser (headless Chromium): shared session across tabs,
// single refresher and single connection per browser, storage rules, single-tab fallback.
// Runs against the real @stvischer/auth-server and the protocol fake of the license server.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeLicenseServer } from '../../packages/server-integration/test/fake-license-server.js';
import { events, launchBrowser, loginInTab, openTab, sleep, startCustomerServer, tabState, waitFor } from './harness.mjs';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
});

async function stack({ clientOptions = {}, fakeOptions = {} } = {}) {
  const fake = await startFakeLicenseServer(fakeOptions);
  fake.addAccount('alice@a.test', 'sandbox');
  const customer = await startCustomerServer({ licenseServer: fake, clientOptions: { followerTimeoutMs: 1500, ...clientOptions } });
  fake.setBackchannel(`${customer.base}/auth/backchannel-logout`);
  await waitFor(() => customer.auth.status().issuer, { what: 'discovery' });
  const context = await browser.newContext();
  return {
    fake,
    customer,
    context,
    refreshes: () => fake.calls.filter((c) => c.path === '/token' && c.body.includes('grant_type=refresh_token')).length,
    relayLogins: () => fake.calls.filter((c) => c.path === '/token' && c.body.includes('password-relay')).length,
    async stop() {
      await context.close();
      await customer.stop();
      await fake.close();
    },
  };
}

const leaderOf = async (pages) => {
  for (const p of pages) if ((await tabState(p)).leader) return p;
  return null;
};

test('login in one tab authenticates every open tab; a new tab starts authenticated without a login', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    const b = await openTab(s.context, s.customer);
    assert.equal((await tabState(b)).authenticated, false);
    await loginInTab(a);
    await waitFor(async () => (await tabState(b)).authenticated, { what: 'tab B authenticated' });
    const sid = (await tabState(a)).sid;
    assert.equal((await tabState(b)).sid, sid);
    assert.equal((await events(b, 'authenticated')).length, 1);

    const c = await openTab(s.context, s.customer);
    await waitFor(async () => (await tabState(c)).authenticated, { what: 'new tab authenticated' });
    assert.equal((await tabState(c)).sid, sid);
    assert.equal(s.relayLogins(), 1, 'exactly one login reached the license server');
    assert.ok(!c.url().includes('/auth/authorize'), 'no redirect in the new tab');
    // Nothing superseded.
    for (const p of [a, b, c]) assert.equal((await events(p, 'forcedLogout')).length, 0);
  } finally {
    await s.stop();
  }
});

test('one WebSocket per browser, and a forced logout reaches all three tabs exactly once', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    await loginInTab(a);
    const b = await openTab(s.context, s.customer);
    const c = await openTab(s.context, s.customer);
    const tabs = [a, b, c];
    for (const p of tabs) await waitFor(async () => (await tabState(p)).authenticated);
    const sid = (await tabState(a)).sid;
    await waitFor(() => s.customer.auth.internals.hub.connectionCount(sid) === 1, { what: 'socket subscribed' });
    await sleep(300);
    assert.equal(s.customer.auth.internals.hub.connectionCount(sid), 1);
    assert.equal(s.customer.auth.internals.hub.connectionCount(), 1, 'one socket in total');

    await s.fake.revoke(sid, 'superseded');
    for (const p of tabs) {
      await waitFor(async () => (await events(p, 'forcedLogout')).length === 1, { what: 'forcedLogout in every tab' });
    }
    await sleep(300);
    for (const p of tabs) {
      assert.deepEqual(await events(p, 'forcedLogout'), [{ reason: 'superseded', sid }]);
      assert.equal((await tabState(p)).authenticated, false);
    }
  } finally {
    await s.stop();
  }
});

test('logout() in one tab: every tab emits loggedOut', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    await loginInTab(a);
    const b = await openTab(s.context, s.customer);
    const c = await openTab(s.context, s.customer);
    for (const p of [b, c]) await waitFor(async () => (await tabState(p)).authenticated);
    await b.evaluate(() => window.client.logout());
    for (const p of [a, b, c]) await waitFor(async () => (await events(p, 'loggedOut')).length === 1, { what: 'loggedOut' });
    await sleep(300);
    for (const p of [a, b, c]) {
      assert.equal((await events(p, 'loggedOut')).length, 1);
      assert.equal((await events(p, 'forcedLogout')).length, 0);
      assert.equal((await tabState(p)).authenticated, false);
    }
    assert.ok(
      s.fake.calls.some((c) => c.path.includes('logout') || c.path.includes('revocation')),
      'relayed to the license server',
    );
  } finally {
    await s.stop();
  }
});

test('five tabs hit an expired token at once: exactly one refresh, all five requests succeed', async () => {
  const s = await stack();
  try {
    const first = await openTab(s.context, s.customer);
    await loginInTab(first);
    const tabs = [first];
    for (let i = 0; i < 4; i++) tabs.push(await openTab(s.context, s.customer));
    for (const p of tabs) await waitFor(async () => (await tabState(p)).authenticated);
    const token = await first.evaluate(() => window.client.getAccessToken());
    for (const p of tabs) assert.equal(await p.evaluate(() => window.client.getAccessToken()), token);
    s.customer.rejected.add(token); // the server now treats it as expired
    const before = s.refreshes();
    const statuses = await Promise.all(tabs.map((p) => p.evaluate(() => window.client.fetch('/api/whoami').then((r) => r.status))));
    assert.deepEqual(statuses, [200, 200, 200, 200, 200]);
    assert.equal(s.refreshes() - before, 1, 'one refresh reached the license server');
    const sid = (await tabState(first)).sid;
    for (const p of tabs) assert.equal((await tabState(p)).sid, sid, 'no reuse detection, session intact');
  } finally {
    await s.stop();
  }
});

test('leader tab closed: another tab takes over, opens the socket and keeps refreshing', async () => {
  const s = await stack({ fakeOptions: { accessTtl: 4 }, clientOptions: { refreshSkewSeconds: 2 } });
  try {
    const a = await openTab(s.context, s.customer);
    await loginInTab(a);
    const b = await openTab(s.context, s.customer);
    const c = await openTab(s.context, s.customer);
    for (const p of [b, c]) await waitFor(async () => (await tabState(p)).authenticated);
    const leader = await leaderOf([a, b, c]);
    assert.ok(leader, 'one tab leads');
    const sid = (await tabState(a)).sid;
    await waitFor(() => s.customer.auth.internals.hub.connectionCount(sid) === 1);
    await leader.close();
    const rest = [a, b, c].filter((p) => p !== leader);
    const next = await waitFor(() => leaderOf(rest), { what: 'new leader' });
    await waitFor(() => s.customer.auth.internals.hub.connectionCount(sid) === 1, { what: 'socket reopened' });
    const before = s.refreshes();
    await waitFor(() => s.refreshes() > before, { what: 'refresh by the new leader', timeout: 10000 });
    const r = await next.evaluate(() => window.client.fetch('/api/whoami').then((x) => x.status));
    assert.equal(r, 200);
    for (const p of rest) assert.equal((await tabState(p)).sid, sid);
  } finally {
    await s.stop();
  }
});

test('frozen leader: the follower takes over after the timeout and refreshes itself', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    await loginInTab(a);
    const b = await openTab(s.context, s.customer);
    await waitFor(async () => (await tabState(b)).authenticated);
    const [leader, follower] = (await tabState(a)).leader ? [a, b] : [b, a];
    const token = await follower.evaluate(() => window.client.getAccessToken());
    s.customer.rejected.add(token);
    // Freeze the leader's main thread for 4 s (like a throttled background tab).
    leader
      .evaluate(() => {
        const end = Date.now() + 4000;
        while (Date.now() < end);
      })
      .catch(() => {});
    await sleep(100);
    const status = await follower.evaluate(() => window.client.fetch('/api/whoami').then((r) => r.status));
    assert.equal(status, 200);
    assert.equal((await tabState(follower)).leader, true, 'follower became leader');
    await waitFor(async () => (await tabState(leader)).leader === false, { what: 'old leader stepped down' });
    assert.equal((await tabState(leader)).sid, (await tabState(follower)).sid);
  } finally {
    await s.stop();
  }
});

test('two tabs call login() at once: one redirect, both end up with the same session', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    const b = await openTab(s.context, s.customer);
    await a.evaluate(() => {
      window.client.login();
    });
    b.evaluate(() => window.client.login().then((u) => (window.loginResult = u)));
    await a.waitForURL(/\/auth\/authorize/);
    await sleep(500);
    assert.ok(!b.url().includes('/auth/authorize'), 'tab B was not redirected');
    await a.fill('#username', 'alice@a.test');
    await a.fill('#password', 'sandbox');
    await a.click('button[type=submit]');
    await a.waitForFunction(() => window.appReady && window.client.isAuthenticated);
    await b.waitForFunction(() => window.loginResult);
    assert.equal((await tabState(a)).sid, (await tabState(b)).sid);
    assert.equal(s.relayLogins(), 1);
  } finally {
    await s.stop();
  }
});

test('access tokens are never written to localStorage, sessionStorage or IndexedDB', async () => {
  const s = await stack();
  try {
    const a = await openTab(s.context, s.customer);
    await loginInTab(a);
    const b = await openTab(s.context, s.customer);
    await waitFor(async () => (await tabState(b)).authenticated);
    const token = await a.evaluate(() => window.client.getAccessToken());
    for (const p of [a, b]) {
      const dump = await p.evaluate(async () => {
        const out = { local: JSON.stringify({ ...localStorage }), session: JSON.stringify({ ...sessionStorage }), idb: [] };
        for (const info of await indexedDB.databases()) {
          const db = await new Promise((res, rej) => {
            const r = indexedDB.open(info.name);
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
          for (const store of db.objectStoreNames) {
            const values = await new Promise((res) => {
              const r = db.transaction(store).objectStore(store).getAll();
              r.onsuccess = () => res(r.result);
            });
            const keys = await new Promise((res) => {
              const r = db.transaction(store).objectStore(store).getAllKeys();
              r.onsuccess = () => res(r.result);
            });
            out.idb.push({
              keys,
              values: values.map((v) => (v && typeof v === 'object' && 'privateKey' in v ? { extractable: v.privateKey.extractable } : v)),
            });
          }
          db.close();
        }
        return out;
      });
      const all = JSON.stringify(dump);
      assert.ok(!all.includes(token), 'no access token persisted');
      assert.ok(all.includes('refresh_token'), 'refresh token in IndexedDB');
      assert.ok(all.includes('"extractable":false'), 'offline key stored, non-extractable');
    }
  } finally {
    await s.stop();
  }
});

test('browser without Web Locks: single-tab mode with a MultiTabUnsupported warning', async () => {
  const s = await stack();
  try {
    const page = await openTab(s.context, s.customer, {
      init: () => {
        Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true });
      },
    });
    const errors = await events(page, 'error');
    assert.equal(errors[0]?.error?.name, 'MultiTabUnsupported');
    await loginInTab(page);
    assert.equal((await tabState(page)).leader, true);
  } finally {
    await s.stop();
  }
});
