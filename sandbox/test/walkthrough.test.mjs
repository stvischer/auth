// Automated walkthrough against a running sandbox (`npm run sandbox -- up`), in headless Chromium.
// Covers customer-server tasks 5.6–5.8 and 7.1–7.4, test-environment 4.3, and the key auth
// scenarios of test-environment 9.2, lease expiry included. Skipped when the sandbox is not reachable.
// Run: npm run sandbox:walkthrough   (it sets and heals faults; the stack ends healed)
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { DEFAULT_PASSWORD, customerForSlot } from '../seed-file.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const state = (() => {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'sandbox/.state/state.json'), 'utf8'));
  } catch {
    return { port: 80 };
  }
})();
const PORT = state.port ?? 80;
const sfx = PORT === 80 ? '' : `:${PORT}`;
const A = `http://customer-a.localhost${sfx}`;
const B = `http://customer-b.localhost${sfx}`;
// Timings of the running profile (sandbox/profiles/<profile>.env), so waits fit both `fast` and `real`.
const TIMING = Object.fromEntries(
  readFileSync(path.join(ROOT, `sandbox/profiles/${state.profile ?? 'fast'}.env`), 'utf8')
    .split('\n')
    .map((line) => /^([A-Z_]+)=(\d+)$/.exec(line.trim()))
    .filter(Boolean)
    .map(([, key, value]) => [key, Number(value)]),
);
// Health checks until the circuit breaker switches, plus margin.
const TO_OFFLINE_MS = (TIMING.HEALTH_CHECK_INTERVAL_S * (TIMING.HEALTH_CHECK_FAILURES_TO_OFFLINE + 2) + 15) * 1000;
const TO_ONLINE_MS = (TIMING.HEALTH_CHECK_INTERVAL_S * (TIMING.HEALTH_CHECK_SUCCESSES_TO_ONLINE + 2) + 15) * 1000;
const REAUTH_MS = (TIMING.REAUTH_GRACE_S + 60) * 1000;
const SERVER_ID_A = /SERVER_ID=(\S+)/.exec(readFileSync(path.join(ROOT, 'sandbox/customers/customer-a.env'), 'utf8'))[1];
const CUSTOMER_ID_A = customerForSlot('a').id;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 30000, interval = 250, what = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

/** HTTP into the sandbox from Node: connect to 127.0.0.1 with the Host header. */
function get(host, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, headers: { host: `${host}${sfx}`, ...headers }, timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body = data;
        try {
          body = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const cli = (...args) => execFileSync('node', ['sandbox/cli.mjs', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const compose = (...args) =>
  spawnSync('docker', ['compose', '-f', 'sandbox/compose.yaml', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, SANDBOX_HTTP_PORT: String(PORT), SANDBOX_PORT_SUFFIX: sfx, SANDBOX_PROFILE: state.profile ?? 'fast' },
  });
const status = async (host) => (await get(host, '/auth/status')).body;
const modeOf = async (host) => (await status(host)).mode;

let up = false;
try {
  up = (await get('customer-a.localhost', '/healthz')).status === 200;
} catch {}
const opts = { skip: up ? false : 'sandbox not running (npm run sandbox -- up)', timeout: 240000 };

let browser;
before(async () => {
  if (up) browser = await chromium.launch({ args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
});
after(async () => {
  await browser?.close();
  if (up) cli('heal');
});

async function open(context, origin = A) {
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.authClient);
  await page.evaluate(() => window.authClient.ready);
  await page.evaluate(() => {
    window.events = [];
    window.authClient.events.on('*', (p, n) => window.events.push([n, JSON.parse(JSON.stringify(p ?? {}))]));
  });
  return page;
}

/** Logs in through the demo app's button and the real login form. Returns the form's error text on failure. */
async function login(page, username, password = DEFAULT_PASSWORD) {
  await page.evaluate(() => document.getElementById('dlg').open && document.getElementById('dlg').close());
  await page.click('#b-login');
  await page.waitForURL(/\/auth\/authorize/);
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('button[type=submit]');
  await page.waitForLoadState('load');
  if (page.url().includes('/auth/authorize')) return (await page.textContent('.error').catch(() => 'login failed')) ?? 'login failed';
  await page.waitForFunction(() => window.authClient?.isAuthenticated, null, { timeout: 15000 });
  await page.evaluate(() => {
    window.events = [];
    window.authClient.events.on('*', (p, n) => window.events.push([n, JSON.parse(JSON.stringify(p ?? {}))]));
  });
  return null;
}

const apiWith = (page, token, p = '/api/whoami') =>
  page.evaluate(
    async ([t, p]) => {
      const r = await fetch(p, { headers: { authorization: `Bearer ${t}` } });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    [token, p],
  );
const token = (page) => page.evaluate(() => window.authClient.getAccessToken());
const eventsOf = (page, name) => page.evaluate((n) => window.events.filter(([e]) => e === n).map(([, p]) => p), name);

test('5.6 / 2.3: stack healthy, issuers agree, demo and client module load, whoami needs a token', opts, async () => {
  const discovery = (await get('license.localhost', '/.well-known/openid-configuration')).body;
  for (const host of ['customer-a.localhost', 'customer-b.localhost']) {
    assert.equal((await get(host, '/healthz')).status, 200);
    assert.equal((await status(host)).issuer, discovery.issuer, `${host} sees the same issuer as the host`);
  }
  const servers = compose('exec', '-T', 'license-server', 'node', 'packages/license-server/bin/license-server.js', 'server', 'list').stdout;
  // The license server links customer A's server UUID to the Ruefa company's UUID from the seed file.
  assert.match(servers, new RegExp(`${SERVER_ID_A}.*${CUSTOMER_ID_A}|${CUSTOMER_ID_A}.*${SERVER_ID_A}`));
  assert.equal((await get('customer-a.localhost', '/')).status, 200);
  const mod = await get('customer-a.localhost', '/vendor/auth-client/index.js');
  assert.equal(mod.status, 200);
  assert.match(mod.headers['content-type'], /javascript/);
  const anon = await get('customer-a.localhost', '/api/whoami');
  assert.equal(anon.status, 401);
});

test('7.1 / 4.3: login through the uplinks, whoami srv = SERVER_ID, slow call, WebSocket open', opts, async () => {
  const ctx = await browser.newContext();
  try {
    const page = await open(ctx);
    assert.equal(await login(page, 'alice@a.test'), null);
    const who = await page.evaluate(async () => (await window.authClient.fetch('/api/whoami')).json());
    assert.equal(who.srv, SERVER_ID_A);
    assert.equal(who.instance, 'customer-a');
    assert.ok(who.sid && who.sub && who.exp);
    const slow = await page.evaluate(async () => {
      const t = Date.now();
      const r = await window.authClient.fetch('/api/slow?ms=2000');
      return { status: r.status, took: Date.now() - t };
    });
    assert.equal(slow.status, 200);
    assert.ok(slow.took >= 1900);
    await page.waitForFunction(() => document.querySelector('#c-ws').textContent === 'open', null, { timeout: 10000 });
  } finally {
    await ctx.close();
  }
});

test('7.2 / 9.2: displacement across browsers, with the WebSocket, with the events path cut, and with the back-channel cut', opts, async () => {
  const one = await browser.newContext();
  const two = await browser.newContext();
  try {
    const p1 = await open(one);
    await login(p1, 'alice@a.test');
    const t1 = await token(p1);
    const p2 = await open(two);
    await login(p2, 'alice@a.test');
    await p1.waitForFunction(() => window.events.some(([n]) => n === 'forcedLogout'), null, { timeout: 5000 });
    assert.deepEqual((await eventsOf(p1, 'forcedLogout'))[0].reason, 'superseded');
    assert.ok(await p1.isVisible('#dlg'), 'forced-logout dialog shown');
    const r1 = await apiWith(p2, t1);
    assert.equal(r1.status, 401);
    assert.equal(r1.body.error, 'session_revoked');

    // Events path cut: no push, but the next request still ends the session.
    cli('fault', 'events', 'cut', '--customer', 'a');
    const p1b = await open(one);
    await login(p1b, 'alice@a.test');
    const t2 = await token(p2);
    await sleep(1000);
    assert.equal((await eventsOf(p2, 'forcedLogout')).length, 0, 'no push while events are cut');
    const r2 = await p2.evaluate(async () => {
      try {
        await window.authClient.fetch('/api/whoami');
        return 'no error';
      } catch (e) {
        return e.reason;
      }
    });
    assert.equal(r2, 'superseded');
    assert.equal((await apiWith(p1b, t2)).body.error, 'session_revoked');
    cli('heal', '--customer', 'a');

    // Back-channel cut: the customer server can't learn of the revocation until it is healed.
    cli('fault', 'backchannel', 'cut', '--customer', 'a');
    const p2b = await open(two);
    await login(p2b, 'alice@a.test');
    const stale = await token(p1b);
    await sleep(1500);
    assert.equal((await apiWith(p2b, stale)).status, 200, 'old token still accepted while the back-channel is cut');
    cli('heal', '--customer', 'a');
    await waitFor(async () => (await apiWith(p2b, stale)).status === 401, { what: 'back-channel retry after heal', timeout: 60000 });
  } finally {
    cli('heal', '--customer', 'a');
    await one.close();
    await two.close();
  }
});

test('7.3: a customer B token is refused at customer A', opts, async () => {
  const ctx = await browser.newContext();
  try {
    const pb = await open(ctx, B);
    assert.equal(await login(pb, 'carol@b.test'), null);
    const tb = await token(pb);
    const pa = await open(ctx, A);
    const r = await apiWith(pa, tb);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'invalid_token');
  } finally {
    await ctx.close();
  }
});

test('9.2: license suspension forces logout with license_invalid; resume allows login again', opts, async () => {
  const ctx = await browser.newContext();
  try {
    const page = await open(ctx);
    await login(page, 'alice@a.test');
    cli('license', 'suspend', '--customer', 'a');
    await page.waitForFunction(() => window.events.some(([n]) => n === 'forcedLogout'), null, { timeout: 10000 });
    assert.equal((await eventsOf(page, 'forcedLogout'))[0].reason, 'license_invalid');
    cli('license', 'resume', '--customer', 'a');
    assert.equal(await login(page, 'alice@a.test'), null);
  } finally {
    cli('license', 'resume', '--customer', 'a');
    await ctx.close();
  }
});

test('9.2: logout in one tab logs out every tab', opts, async () => {
  const ctx = await browser.newContext();
  try {
    const t1 = await open(ctx);
    await login(t1, 'alice@a.test');
    const t2 = await open(ctx);
    await t2.waitForFunction(() => window.authClient.isAuthenticated, null, { timeout: 5000 });
    assert.equal(await t2.evaluate(() => window.authClient.sid), await t1.evaluate(() => window.authClient.sid));
    await t2.click('#b-logout');
    await t1.waitForFunction(() => !window.authClient.isAuthenticated, null, { timeout: 5000 });
    assert.equal((await eventsOf(t1, 'loggedOut')).length, 1);
    assert.equal((await eventsOf(t1, 'forcedLogout')).length, 0);
  } finally {
    await ctx.close();
  }
});

test(
  '7.4 / 5.7 / 9.2: outage: unknown user refused, offline login after one online login, restart offline, continuation, recovery with re-auth',
  // Two offline switches, two restarts, one switch back and the re-auth grace (10 min with `real`).
  { ...opts, timeout: 120000 + 2 * TO_OFFLINE_MS + TO_ONLINE_MS + REAUTH_MS },
  async () => {
    const ctx = await browser.newContext();
    const other = await browser.newContext();
    try {
      // Alice: online session that will continue through the outage.
      const cont = await open(other);
      await login(cont, 'alice@a.test');

      cli('fault', 'license', 'cut', '--customer', 'a');
      await waitFor(async () => (await modeOf('customer-a.localhost')) === 'offline', { what: 'customer A offline', timeout: TO_OFFLINE_MS });
      await cont.waitForFunction(() => window.authClient.mode === 'offline', null, { timeout: TO_OFFLINE_MS });
      assert.ok(await cont.isVisible('#offline-banner'), 'limited-mode banner shown');
      // Bob never logged in at customer A: no offline login. (Own browser, so his failed attempt
      // doesn't leave a pending login in Alice's.)
      const bobCtx = await browser.newContext();
      const page = await open(bobCtx);
      const error = await login(page, 'bob@a.test');
      assert.match(error, /central login service|unreachable/i);
      await bobCtx.close();

      // Restart customer A while the license server is unreachable: healthy, offline (5.7).
      compose('restart', 'customer-a');
      await waitFor(async () => (await get('customer-a.localhost', '/healthz')).status === 200, { what: 'customer A healthy after restart' });
      await waitFor(async () => (await modeOf('customer-a.localhost')) === 'offline', { what: 'offline after restart', timeout: TO_OFFLINE_MS });

      // Alice logs in offline (she logged in online before): offline iss and amr.
      const p2 = await open(ctx);
      assert.equal(await login(p2, 'alice@a.test'), null);
      const who = await p2.evaluate(async () => (await window.authClient.fetch('/api/whoami')).json());
      assert.equal(who.iss, A);
      assert.ok(who.amr.includes('offline'));
      // The offline login displaced Alice's continued session.
      await cont.waitForFunction(() => window.events.some(([n]) => n === 'forcedLogout'), null, { timeout: 15000 });

      // Restart while offline: the offline token is still accepted.
      const offlineToken = await token(p2);
      compose('restart', 'customer-a');
      await waitFor(async () => (await get('customer-a.localhost', '/healthz')).status === 200, { what: 'customer A back' });
      await waitFor(async () => (await apiWith(p2, offlineToken)).status === 200, { what: 'offline token accepted after restart', timeout: 20000 });

      // Recovery: journal uploaded; the offline-login session must sign in again after REAUTH_GRACE_S.
      cli('heal', '--customer', 'a');
      await waitFor(async () => (await modeOf('customer-a.localhost')) === 'online', { what: 'customer A online', timeout: TO_ONLINE_MS });
      await waitFor(async () => (await status('customer-a.localhost')).journalPending === 0, { what: 'journal uploaded', timeout: TO_ONLINE_MS });
      await p2.waitForFunction(() => window.events.some(([n]) => n === 'reauthRequired'), null, { timeout: REAUTH_MS });
      assert.equal((await eventsOf(p2, 'forcedLogout')).length, 0);
    } finally {
      cli('heal');
      await ctx.close();
      await other.close();
    }
  },
);

test(
  '9.2: lease expiry: an outage longer than the lease stops offline use with license_unavailable; the session survives and works again after recovery',
  // Up to ~1 min for the short lease, 1 min until it expires, 2 min for the last offline token, then recovery.
  {
    ...opts,
    timeout: 480000,
    skip: opts.skip || (state.profile === 'real' ? 'needs the fast profile (hourly lease fetch, 15 min offline tokens with real)' : false),
  },
  async () => {
    const ctx = await browser.newContext();
    const other = await browser.newContext();
    // The seeded grace (600 s with `fast`, 72 h with `real`), to restore afterwards.
    const graceBefore = /lease grace (\d+) s/.exec(cli('license', 'show', '--customer', 'a'))?.[1];
    assert.ok(graceBefore, 'license show reports the lease grace');
    try {
      // Alice logs in online first, so customer A has stored her credentials for offline login.
      const cont = await open(ctx);
      assert.equal(await login(cont, 'alice@a.test'), null);
      const centralToken = await token(cont);

      // Shorten the grace to one minute and wait for a lease fetched with it (fetch interval: 30 s with `fast`).
      cli('license', 'grace', '1m', '--customer', 'a');
      const leaseExpiry = await waitFor(
        async () => {
          const lease = (await status('customer-a.localhost')).lease;
          const ms = Date.parse(lease?.expiresAt) - Date.now();
          return lease?.valid && ms > 0 && ms <= 70000 ? Date.parse(lease.expiresAt) : null;
        },
        { what: 'a lease with the one-minute grace', timeout: 90000 },
      );

      cli('fault', 'license', 'cut', '--customer', 'a');
      await waitFor(async () => (await modeOf('customer-a.localhost')) === 'offline', { what: 'customer A offline' });
      assert.ok(Date.now() < leaseExpiry, 'offline before the lease ran out (otherwise the test proves nothing)');
      assert.equal((await status('customer-a.localhost')).lease.valid, true);

      // The lease runs out while customer A stays offline.
      await waitFor(async () => (await status('customer-a.localhost')).lease.valid === false, {
        what: 'lease expired',
        timeout: leaseExpiry - Date.now() + 30000,
        interval: 1000,
      });

      // Running session: an offline token issued before the expiry still works until it runs out
      // (2 min with `fast`); after that, renewal fails and the client's fetch rejects with license_unavailable.
      await waitFor(
        () =>
          cont.evaluate(async () => {
            try {
              await window.authClient.fetch('/api/whoami');
              return false;
            } catch (e) {
              return e.code === 'license_unavailable';
            }
          }),
        { what: 'requests failing with license_unavailable', timeout: 180000, interval: 5000 },
      );
      // The expired central token is refused outright.
      assert.equal((await apiWith(cont, centralToken)).status, 401);
      // The client keeps the session: no forced logout, no re-auth prompt, still authenticated.
      assert.equal((await eventsOf(cont, 'forcedLogout')).length, 0);
      assert.equal((await eventsOf(cont, 'reauthRequired')).length, 0);
      assert.equal(await cont.evaluate(() => window.authClient.isAuthenticated), true);

      // Offline login is refused, even for Alice, whose credentials are stored.
      const page = await open(other);
      await page.click('#b-login');
      await page.waitForURL(/\/auth\/authorize/);
      await page.fill('#username', 'alice@a.test');
      await page.fill('#password', DEFAULT_PASSWORD);
      await page.click('button[type=submit]');
      await page.waitForFunction(() => /license_unavailable/.test(document.getElementById('api-result').textContent), null, { timeout: 15000 });
      assert.equal(await page.evaluate(() => window.authClient.isAuthenticated), false);

      // Recovery: a fresh lease, and Alice's session goes back to central refresh without a new login.
      cli('license', 'grace', graceBefore, '--customer', 'a');
      cli('heal', '--customer', 'a');
      await waitFor(async () => (await modeOf('customer-a.localhost')) === 'online', { what: 'customer A online' });
      await waitFor(async () => (await status('customer-a.localhost')).lease.valid, { what: 'new lease after recovery', timeout: 60000 });
      const who = await waitFor(
        async () => {
          const r = await cont.evaluate(async () => {
            const res = await window.authClient.fetch('/api/whoami');
            return { status: res.status, body: await res.json() };
          });
          return r.status === 200 ? r.body : null;
        },
        { what: "Alice's session working again", timeout: 60000 },
      );
      assert.equal(who.srv, SERVER_ID_A);
      assert.equal((await eventsOf(cont, 'forcedLogout')).length, 0);
    } finally {
      cli('license', 'grace', graceBefore, '--customer', 'a');
      cli('heal', '--customer', 'a');
      await ctx.close();
      await other.close();
    }
  },
);

test('5.8: editing packages/server-integration/src restarts both customers within 10 s, state kept', opts, async () => {
  const file = path.join(ROOT, 'packages/server-integration/src/index.js');
  const original = readFileSync(file, 'utf8');
  const leaseBefore = (await status('customer-a.localhost')).lease;
  const since = new Date().toISOString();
  try {
    appendFileSync(file, '\n// sandbox walkthrough: watch test\n');
    await waitFor(
      () => {
        const logs = compose('logs', '--since', since, 'customer-a', 'customer-b').stdout;
        return Promise.resolve((logs.match(/listening on 3000/g) ?? []).length >= 2);
      },
      { timeout: 10000, what: 'both customers restarted' },
    );
  } finally {
    writeFileSync(file, original);
  }
  await waitFor(async () => (await get('customer-a.localhost', '/healthz')).status === 200, { what: 'healthy again' });
  const after = (await status('customer-a.localhost')).lease;
  assert.equal(after.valid, true);
  assert.equal(after.expiresAt >= leaseBefore.expiresAt, true, 'lease kept from the state volume');
});

// customer-server 8.3: needs `npm run sandbox -- up --profile multi`.
test(
  '8.3 multi: whoami answers from both instances; a back-channel logout at one reaches a socket on the other',
  { ...opts, skip: opts.skip || (state.multi ? false : 'not started with --profile multi') },
  async () => {
    const ctx = await browser.newContext();
    const other = await browser.newContext();
    try {
      const page = await open(ctx);
      await login(page, 'alice@a.test');
      const instances = new Set();
      for (let i = 0; i < 8; i++) instances.add((await page.evaluate(async () => (await window.authClient.fetch('/api/whoami')).json())).instance);
      assert.deepEqual([...instances].sort(), ['customer-a', 'customer-a-2']);
      await page.waitForFunction(() => document.querySelector('#c-ws').textContent === 'open', null, { timeout: 10000 });
      // The displacement's back-channel lands on either instance (round robin); the socket may be on the other.
      for (let round = 0; round < 2; round++) {
        const p2 = await open(other);
        await login(p2, 'alice@a.test');
        await page.waitForFunction(() => window.events.some(([n]) => n === 'forcedLogout'), null, { timeout: 5000 });
        await login(page, 'alice@a.test');
        await page.waitForFunction(() => document.querySelector('#c-ws').textContent === 'open', null, { timeout: 10000 });
      }
    } finally {
      await ctx.close();
      await other.close();
    }
  },
);
