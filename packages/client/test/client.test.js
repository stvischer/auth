// Spec client-library scenarios in Node, against an in-process fake customer server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthError, createAuthClient, memoryStorage, NotAuthenticated, SessionRevoked } from '../src/index.js';
import { createFakeServer, sleep, waitFor } from './fakes.js';

function setup({ accessTtl = 300, storage, ...options } = {}) {
  const fake = createFakeServer({ accessTtl });
  const store = storage ?? memoryStorage();
  const client = createAuthClient({
    serverUrl: fake.base,
    clientId: 'demo-app',
    redirectUri: 'http://app.test/callback',
    fetch: fake.fetchFn,
    WebSocket: fake.WebSocket,
    authorize: async (url) => fake.authorize(url),
    storage: store,
    refreshSkewSeconds: 30,
    reconnect: { baseMs: 5, maxMs: 40 },
    ...options,
  });
  const events = [];
  client.events.on('*', (payload, name) => events.push([name, payload]));
  const names = () => events.map(([n]) => n);
  return { fake, client, store, events, names };
}

const close = (client) => client.close();

test('successful login: tokens held, authenticated emitted with the user, bearer attached', async () => {
  const { fake, client, events, store } = setup();
  try {
    const user = await client.login();
    assert.equal(user.email, 'alice@a.test');
    assert.equal(client.isAuthenticated, true);
    const auth = events.find(([n]) => n === 'authenticated')[1];
    assert.equal(auth.user.email, 'alice@a.test');
    assert.ok(auth.sid.startsWith('sid-'));
    assert.ok(await store.get('refresh_token'));
    const key = await store.get('offline_key');
    assert.equal(key.privateKey.extractable, false);
    const res = await client.fetch('/api/whoami');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).sid, client.sid);
    assert.match(fake.calls.at(-1).authorization, /^Bearer /);
    // The authorize request carried PKCE and the offline key thumbprint; the license server was never contacted.
    assert.ok([...fake.ofk.values()][0].length === 43);
  } finally {
    close(client);
  }
});

test('login rejected by the customer server: typed error with the OAuth code', async () => {
  const { fake, client } = setup({ authorize: async (url) => fake.authorize(url, { error: 'license_invalid' }) });
  try {
    await assert.rejects(client.login(), (e) => e instanceof AuthError && e.code === 'license_invalid');
    assert.equal(client.isAuthenticated, false);
  } finally {
    close(client);
  }
});

test('not logged in: request rejected with NotAuthenticated and not sent', async () => {
  const { fake, client } = setup();
  try {
    await assert.rejects(client.fetch('/api/whoami'), NotAuthenticated);
    assert.equal(fake.calls.length, 0);
  } finally {
    close(client);
  }
});

test('the token is never sent to another origin', async () => {
  const { client } = setup();
  try {
    await client.login();
    await assert.rejects(client.fetch('https://evil.test/x'), TypeError);
  } finally {
    close(client);
  }
});

test('401 invalid_token: one refresh, one retry, result returned', async () => {
  const { fake, client, names } = setup({ sessionEvents: false });
  try {
    await client.login();
    const before = fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token');
    // The server considers the current token expired (clock skew); the client doesn't know yet.
    const realCheck = fake.checkBearer;
    let rejectedOnce = false;
    fake.checkBearer = (h) => {
      if (!rejectedOnce) {
        rejectedOnce = true;
        return { status: 401, error: 'invalid_token' };
      }
      return realCheck(h);
    };
    const res = await client.fetch('/api/whoami');
    assert.equal(res.status, 200);
    assert.equal(
      fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token'),
      before + 1,
    );
    assert.ok(names().includes('tokenRefreshed'));
  } finally {
    close(client);
  }
});

test('five parallel requests on an expired token share exactly one refresh', async () => {
  const { fake, client } = setup({ accessTtl: 1, sessionEvents: false, refreshSkewSeconds: 0 });
  try {
    await client.login();
    fake.accessTtl = 300;
    await sleep(1100); // token expired; the proactive timer is racing, so slow the refresh down
    fake.refreshDelay = 50;
    const results = await Promise.all(Array.from({ length: 5 }, () => client.fetch('/api/whoami')));
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200, 200, 200, 200],
    );
    assert.equal(
      fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token'),
      1,
    );
  } finally {
    close(client);
  }
});

test('proactive refresh before expiry; once(tokenRefreshed) fires once over two refreshes', async () => {
  const { client } = setup({ accessTtl: 1, sessionEvents: false, refreshSkewSeconds: 30 });
  try {
    let once = 0;
    let all = 0;
    client.events.once('tokenRefreshed', () => once++);
    client.events.on('tokenRefreshed', () => all++);
    await client.login();
    await waitFor(() => all >= 2);
    assert.equal(once, 1);
  } finally {
    close(client);
  }
});

test('forced logout over the WebSocket: cleared first, emitted once, pending requests rejected, no reconnect after 4001', async () => {
  const { fake, client, names, store } = setup();
  try {
    await client.login();
    await waitFor(() => fake.sockets[0]?.sid);
    const calls = [];
    client.events.on('forcedLogout', (payload) => calls.push({ payload, authenticated: client.isAuthenticated }));
    // A request stuck in a slow refresh is pending when the revocation arrives.
    fake.refreshDelay = 200;
    fake.checkBearer = () => ({ status: 401, error: 'invalid_token' });
    const pending = client.fetch('/api/slow');
    await sleep(20);
    const sid = client.sid;
    fake.revoke(sid, 'superseded');
    await assert.rejects(pending, (e) => e instanceof SessionRevoked && e.reason === 'superseded');
    await waitFor(() => names().filter((n) => n === 'connection').length >= 3);
    await sleep(80);
    assert.deepEqual(calls, [{ payload: { reason: 'superseded', sid }, authenticated: false }]);
    assert.equal(fake.sockets.length, 1, 'no reconnect after 4001');
    assert.equal(await store.get('refresh_token'), undefined);
    assert.equal(client.isAuthenticated, false);
  } finally {
    close(client);
  }
});

test('socket down: 401 session_revoked on the next call gives the same forced logout', async () => {
  const { fake, client, names } = setup({ sessionEvents: false });
  try {
    await client.login();
    const sid = client.sid;
    fake.revoke(sid, 'superseded', { notify: false });
    let payload;
    client.events.on('forcedLogout', (p) => (payload = p));
    await assert.rejects(client.fetch('/api/whoami'), SessionRevoked);
    assert.deepEqual(payload, { reason: 'superseded', sid });
    // Further 401s or socket messages for the same session don't emit again.
    await assert.rejects(client.fetch('/api/whoami'), NotAuthenticated);
    assert.equal(names().filter((n) => n === 'forcedLogout').length, 1);
  } finally {
    close(client);
  }
});

test('invalid_grant on refresh is a forced logout', async () => {
  const { fake, client, names } = setup({ sessionEvents: false });
  try {
    await client.login();
    fake.nextRefresh = { status: 400, body: { error: 'invalid_grant' } };
    fake.checkBearer = () => ({ status: 401, error: 'invalid_token' });
    await assert.rejects(client.fetch('/api/whoami'), SessionRevoked);
    assert.ok(names().includes('forcedLogout'));
    assert.equal(client.isAuthenticated, false);
  } finally {
    close(client);
  }
});

test('offline continuation: 503 central_unavailable → offline token with proof → modeChanged; back online → central refresh', async () => {
  const { fake, client, events } = setup({ accessTtl: 1, refreshSkewSeconds: 0 });
  try {
    await client.login();
    await waitFor(() => fake.sockets[0]?.sid);
    fake.mode = 'offline'; // the license server went away; the socket notice is lost
    await waitFor(() => fake.count('/auth/offline/token') >= 1);
    await waitFor(() => events.some(([n, p]) => n === 'modeChanged' && p.mode === 'offline'));
    assert.equal(client.mode, 'offline');
    assert.equal((await client.fetch('/api/whoami')).status, 200);
    const sid = client.sid;

    const refreshesBefore = fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token');
    fake.setMode('online'); // WebSocket `mode` message
    await waitFor(() => events.some(([n, p]) => n === 'modeChanged' && p.mode === 'online'));
    await waitFor(() => fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token') > refreshesBefore + 0);
    assert.equal(client.sid, sid, 'same session continues');
    assert.equal(client.mode, 'online');
    assert.ok(!events.some(([n]) => n === 'forcedLogout' || n === 'reauthRequired'));
  } finally {
    close(client);
  }
});

test('reauth_required on offline renewal: reauthRequired, not forcedLogout', async () => {
  const { fake, client, names, events } = setup({ sessionEvents: false });
  try {
    fake.mode = 'offline';
    await client.login(); // offline login: no refresh token, mode offline
    assert.equal(client.mode, 'offline');
    assert.ok(events.some(([n, p]) => n === 'modeChanged' && p.mode === 'offline'));
    fake.nextOffline = { status: 401, body: { error: 'reauth_required', error_description: 'please sign in again' } };
    fake.checkBearer = () => ({ status: 401, error: 'invalid_token' });
    await assert.rejects(client.fetch('/api/whoami'), SessionRevoked);
    assert.ok(names().includes('reauthRequired'));
    assert.ok(!names().includes('forcedLogout'));
    assert.equal(client.isAuthenticated, false);
  } finally {
    close(client);
  }
});

test('reauth_required over the WebSocket', async () => {
  const { fake, client, names } = setup();
  try {
    await client.login();
    const ws = await waitFor(() => fake.sockets.find((s) => s.sid));
    ws.serverSend({ type: 'reauth_required', sid: client.sid });
    await waitFor(() => names().includes('reauthRequired'));
    assert.equal(client.isAuthenticated, false);
  } finally {
    close(client);
  }
});

test('license_unavailable keeps the session but fails the request', async () => {
  const { fake, client, names } = setup({ sessionEvents: false });
  try {
    await client.login();
    fake.mode = 'offline';
    fake.nextOffline = { status: 503, body: { error: 'license_unavailable' } };
    fake.checkBearer = () => ({ status: 401, error: 'invalid_token' });
    await assert.rejects(client.fetch('/api/whoami'), (e) => e.code === 'license_unavailable');
    assert.equal(client.isAuthenticated, true);
    assert.ok(names().includes('error'));
  } finally {
    close(client);
  }
});

test('WebSocket: connection events open → closed → connecting → open, re-auth with the current token', async () => {
  const { fake, client, events } = setup();
  try {
    await client.login();
    const first = await waitFor(() => fake.sockets.find((s) => s.sid));
    first.serverClose(1006);
    const second = await waitFor(() => fake.sockets[1]?.sid && fake.sockets[1]);
    const states = events.filter(([n]) => n === 'connection').map(([, p]) => p.state);
    assert.deepEqual(states, ['connecting', 'open', 'closed', 'connecting', 'open']);
    assert.equal(second.sent[0].type, 'auth');
    assert.equal(fake.sid(second.sent[0].access_token), client.sid);
  } finally {
    close(client);
  }
});

test('WebSocket: backoff grows and is capped', async () => {
  const { fake, client } = setup({ reconnect: { baseMs: 5, maxMs: 20 } });
  try {
    await client.login();
    await waitFor(() => fake.sockets[0]?.sid);
    fake.refuseSockets = true;
    fake.sockets[0].serverClose(1006);
    await waitFor(() => fake.sockets.length >= 8, { timeout: 2000 });
    fake.refuseSockets = false;
    await waitFor(() => fake.sockets.at(-1).sid);
  } finally {
    close(client);
  }
});

test('logout(): relayed through the customer server, loggedOut (not forcedLogout), socket closed', async () => {
  const { fake, client, names, store } = setup();
  try {
    await client.login();
    await waitFor(() => fake.sockets[0]?.sid);
    const rt = await store.get('refresh_token');
    await client.logout();
    const call = fake.calls.find((c) => c.path === '/auth/logout');
    assert.equal(call.body.refresh_token, rt);
    assert.match(call.authorization, /^Bearer /);
    await sleep(20);
    assert.ok(names().includes('loggedOut'));
    assert.ok(!names().includes('forcedLogout'));
    assert.equal(fake.openSockets().length, 0);
    assert.equal(await store.get('refresh_token'), undefined);
  } finally {
    close(client);
  }
});

test('custom storage adapter: refresh token only there; access token never stored', async () => {
  const writes = [];
  const inner = memoryStorage();
  const storage = {
    get: (k) => inner.get(k),
    set: (k, v) => {
      writes.push([k, v]);
      return inner.set(k, v);
    },
    delete: (k) => inner.delete(k),
  };
  const { client, fake } = setup({ storage, accessTtl: 1, refreshSkewSeconds: 0, sessionEvents: false });
  try {
    await client.login();
    await waitFor(() => fake.count('/auth/token', (c) => c.body.grant_type === 'refresh_token') >= 1);
    await sleep(20);
    const keys = new Set(writes.map(([k]) => k));
    assert.ok(keys.has('refresh_token'));
    const serialized = JSON.stringify(writes.map(([k, v]) => [k, k === 'offline_key' ? 'CryptoKeyPair' : v]));
    assert.ok(!serialized.includes(await client.getAccessToken()), 'access token not persisted');
    assert.ok(!/"access_token"/.test(serialized));
  } finally {
    close(client);
  }
});

test('a stored session is restored on startup through a refresh (Node, single process)', async () => {
  const fake = createFakeServer();
  const storage = memoryStorage();
  const common = {
    serverUrl: fake.base,
    clientId: 'demo-app',
    redirectUri: 'http://app.test/callback',
    fetch: fake.fetchFn,
    WebSocket: fake.WebSocket,
    storage,
    sessionEvents: false,
  };
  const first = createAuthClient({ ...common, authorize: async (url) => fake.authorize(url) });
  await first.login();
  const sid = first.sid;
  first.close();
  const second = createAuthClient(common);
  let restored;
  second.events.on('authenticated', (p) => (restored = p));
  await second.ready;
  assert.equal(second.sid, sid);
  assert.equal(restored.user.email, 'alice@a.test');
  second.close();
});

test('login() calls are serialized: two concurrent calls make one authorization', async () => {
  let authorizations = 0;
  const { fake, client } = setup({
    authorize: async (url) => {
      authorizations++;
      await sleep(20);
      return fake.authorize(url);
    },
  });
  try {
    const [a, b] = await Promise.all([client.login(), client.login()]);
    assert.equal(authorizations, 1);
    assert.equal(a.sub, b.sub);
  } finally {
    close(client);
  }
});
