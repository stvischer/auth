// Specs: server-integration, session-events, customer-server-login (online path).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAuthServer, ConfigurationError } from '../src/index.js';
import { api, AUDIENCE, connectWs, exchange, login, newClient, openForm, postJson, SERVER_ID, sleep, startStack, submitForm, waitFor } from './helpers.js';
import { startFakeLicenseServer } from './fake-license-server.js';
import http from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

const base = { issuer: 'http://license.localhost', audience: AUDIENCE, clientId: 'c', clientSecret: 's', stateDir: '/tmp/x', allowInsecureLocalhost: true };

describe('configuration', () => {
  test('missing SERVER_ID names SERVER_ID', async () => {
    await assert.rejects(
      () => createAuthServer({ ...base }),
      (e) => e instanceof ConfigurationError && /SERVER_ID/.test(e.message),
    );
  });
  test('malformed SERVER_ID must be a UUID', async () => {
    await assert.rejects(() => createAuthServer({ ...base, serverId: 'customer-a' }), /must be a UUID/);
  });
  test('offline login needs a store key', async () => {
    await assert.rejects(() => createAuthServer({ ...base, serverId: SERVER_ID, offlineLogin: true }), /offlineStoreKey/);
  });
  test('http issuer only with allowInsecureLocalhost on *.localhost', async () => {
    await assert.rejects(() => createAuthServer({ ...base, serverId: SERVER_ID, allowInsecureLocalhost: false }), /https/);
    await assert.rejects(() => createAuthServer({ ...base, serverId: SERVER_ID, issuer: 'http://license.example.com' }), /https/);
  });
  test('minimal setup: defaults for the fallback, offline login off, does not wait for discovery', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'auth-'));
    const started = Date.now();
    const auth = await createAuthServer({ ...base, serverId: SERVER_ID, stateDir, issuer: 'http://unreachable.localhost:9', log: () => {} });
    assert.ok(Date.now() - started < 2000, 'creating does not block on the license server');
    const s = auth.status();
    assert.equal(s.offlineLogin, false);
    assert.equal(s.lease.valid, false);
    await auth.close();
  });
});

describe('online path', () => {
  let stack;
  before(async () => {
    const fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    fake.addAccount('bob@a.test', 'sandbox');
    stack = await startStack({ fake });
    fake.setBackchannel(`${stack.base}/auth/backchannel-logout`);
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  test('discovery: issuer and keys found without further configuration', () => {
    assert.equal(stack.auth.status().issuer, stack.fake.issuer);
    assert.equal(stack.auth.status().mode, 'online');
  });

  test('valid token: handler sees sub, sid, customer_id, license_id, scope', async () => {
    const token = await stack.fake.accessToken({ customer_id: 'customer-a', license_id: 'l' });
    const r = await api(stack, token);
    assert.equal(r.status, 200);
    for (const k of ['sub', 'sid', 'customer_id', 'license_id', 'scope']) assert.ok(r.body[k], k);
  });

  test('token for another customer: 401 invalid_token', async () => {
    const r = await api(stack, await stack.fake.accessToken({}, { aud: 'http://customer-b.localhost' }));
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /error="invalid_token"/);
  });

  test('expired token: 401 invalid_token (30 s leeway)', async () => {
    const iat = Math.floor(Date.now() / 1000) - 400;
    const expired = await stack.fake.accessToken({}, { ttl: 300, iat });
    assert.equal((await api(stack, expired)).status, 401);
    const justExpired = await stack.fake.accessToken({}, { ttl: 300, iat: Math.floor(Date.now() / 1000) - 310 });
    assert.equal((await api(stack, justExpired)).status, 200, 'within the leeway');
  });

  test('missing token: 401', async () => {
    assert.equal((await api(stack, null)).status, 401);
  });

  test('unknown signing key: JWKS refetched once, rate-limited', async () => {
    await stack.fake.rotateKey();
    await sleep(250);
    const jwksCalls = () => stack.fake.calls.filter((c) => c.path === '/jwks').length;
    const before = jwksCalls();
    const token = await stack.fake.accessToken();
    assert.equal((await api(stack, token)).status, 200);
    assert.equal(jwksCalls(), before + 1);
    // A token with a kid that doesn't exist anywhere: no refetch storm.
    const forged = token.replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid: 'nope' })).toString('base64url'));
    await api(stack, forged);
    await api(stack, forged);
    assert.ok(jwksCalls() <= before + 2);
  });

  test('back-channel: valid logout token denylists the sid; requests get session_revoked', async () => {
    const token = await stack.fake.accessToken({ sid: 'S1' });
    assert.equal((await api(stack, token)).status, 200);
    assert.equal(await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'S1', sub: 'u' }), 200);
    const r = await api(stack, token);
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /error="session_revoked"/);
    assert.equal(r.body.error, 'session_revoked');
  });

  test('back-channel: forged token or wrong aud gives 400 and changes nothing', async () => {
    const token = await stack.fake.accessToken({ sid: 'S2' });
    const wrongAud = await stack.fake.logoutToken({ sid: 'S2', sub: 'u' }, { aud: 'customer-b' });
    const res = await fetch(`${stack.base}/auth/backchannel-logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: wrongAud }).toString(),
    });
    assert.equal(res.status, 400);
    const forged = await postJson(stack, '/auth/backchannel-logout', { logout_token: 'a.b.c' });
    assert.equal(forged.status, 400);
    assert.equal((await api(stack, token)).status, 200);
  });

  test('login while online: code, tokens from the license server, X-Server-Id sent', async () => {
    const { tokens } = await login(stack);
    assert.ok(tokens.access_token && tokens.refresh_token && tokens.id_token);
    assert.equal(tokens.mode, 'online');
    assert.equal(tokens.credentials_version, undefined, 'internal members are not passed to the client');
    const relay = stack.fake.calls.filter((c) => c.path === '/token').at(-1);
    assert.equal(relay.serverId, SERVER_ID);
    assert.equal((await api(stack, tokens.access_token)).status, 200);
  });

  test('every call to the license server carries X-Server-Id', () => {
    const authed = stack.fake.calls.filter((c) => !['/.well-known/openid-configuration', '/jwks'].includes(c.path));
    assert.ok(authed.length > 0);
    for (const c of authed) assert.equal(c.serverId, SERVER_ID, c.path);
  });

  test('state is passed back, ofk reaches the access token', async () => {
    const client = await newClient();
    const form = await openForm(stack, client, { state: 's-123' });
    const r = await submitForm(stack, form, 'bob@a.test', 'sandbox');
    assert.equal(r.state, 's-123');
    const { body } = await exchange(stack, client, r.code);
    const claims = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url'));
    assert.equal(claims.ofk, client.ofk);
    assert.equal(claims.srv, SERVER_ID);
  });

  test('missing PKCE: invalid_request and no form', async () => {
    const client = await newClient();
    const r = await openForm(stack, client, { extra: { code_challenge: '' } });
    assert.equal(r.status, 400);
    assert.match(r.html, /invalid_request/);
    assert.doesNotMatch(r.html, /type="password"/);
  });

  test('unregistered redirect URI: error page, no redirect', async () => {
    const client = await newClient();
    const r = await openForm(stack, client, { redirectUri: 'https://evil.example/cb' });
    assert.equal(r.status, 400);
    assert.doesNotMatch(r.html, /type="password"/);
  });

  test('code used twice: invalid_grant; wrong verifier: invalid_grant', async () => {
    const client = await newClient();
    const form = await openForm(stack, client);
    const r = await submitForm(stack, form, 'alice@a.test', 'sandbox');
    const first = await exchange(stack, client, r.code);
    assert.equal(first.status, 200);
    const second = await exchange(stack, client, r.code);
    assert.equal(second.status, 400);
    assert.equal(second.body.error, 'invalid_grant');
    const other = await newClient();
    const form2 = await openForm(stack, other);
    const r2 = await submitForm(stack, form2, 'alice@a.test', 'sandbox');
    const wrong = await exchange(stack, client, r2.code);
    assert.equal(wrong.body.error, 'invalid_grant');
  });

  test('wrong password: form shows an error, no code', async () => {
    const client = await newClient();
    const r = await submitForm(stack, await openForm(stack, client), 'alice@a.test', 'nope');
    assert.equal(r.code, null);
    assert.equal(r.status, 401);
    assert.match(r.html, /Wrong e-mail or password/);
  });

  test('tampered form request is refused', async () => {
    const client = await newClient();
    const form = await openForm(stack, client);
    const r = await submitForm(stack, { ...form, requestId: `${form.requestId}x` }, 'alice@a.test', 'sandbox');
    assert.equal(r.status, 400);
  });

  test('refresh is relayed; invalid refresh token gives invalid_grant', async () => {
    const { tokens } = await login(stack);
    const r = await postJson(stack, '/auth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    assert.equal(r.status, 200);
    assert.notEqual(r.body.refresh_token, tokens.refresh_token);
    const again = await postJson(stack, '/auth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    assert.equal(again.body.error, 'invalid_grant');
  });

  test('logout is relayed and the session stops working', async () => {
    const { tokens } = await login(stack, 'bob@a.test');
    const r = await postJson(stack, '/auth/logout', { refresh_token: tokens.refresh_token }, { authorization: `Bearer ${tokens.access_token}` });
    assert.deepEqual(r.body, { ok: true, relayed: true });
    assert.equal((await api(stack, tokens.access_token)).body.error, 'session_revoked');
  });

  test('license server error ends the login with the OAuth error at the redirect URI', async () => {
    stack.fake.setLease({ status: 'suspended' });
    try {
      const client = await newClient();
      const r = await submitForm(stack, await openForm(stack, client), 'alice@a.test', 'sandbox');
      assert.equal(r.status, 303);
      assert.equal(r.error, 'license_invalid');
    } finally {
      stack.fake.setLease({ status: 'active' });
    }
  });

  test('login rate limit per account', async () => {
    const limited = await startStack({ options: { rateLimits: { account: { max: 2, windowSeconds: 60 } } } });
    try {
      const client = await newClient();
      for (let i = 0; i < 2; i++) await submitForm(limited, await openForm(limited, client), 'x@a.test', 'bad');
      const r = await submitForm(limited, await openForm(limited, client), 'x@a.test', 'bad');
      assert.equal(r.status, 429);
    } finally {
      await limited.stop();
    }
  });

  test('per-IP rate limit: a forged X-Forwarded-For does not give a fresh address', async () => {
    const limited = await startStack({ options: { rateLimits: { ip: { max: 2, windowSeconds: 60 } } } });
    try {
      const client = await newClient();
      // Each attempt claims another address and another account; all of them come from 127.0.0.1.
      const attempt = async (i) =>
        (await submitForm(limited, await openForm(limited, client), `user${i}@a.test`, 'bad', { headers: { 'x-forwarded-for': `198.51.100.${i}` } })).status;
      await attempt(0);
      await attempt(1);
      assert.equal(await attempt(2), 429, 'all three attempts count for the socket address');
    } finally {
      await limited.stop();
    }
  });

  test('per-IP rate limit behind a trusted proxy: the address the proxy appended counts', async () => {
    const limited = await startStack({ options: { trustedProxies: ['loopback'], rateLimits: { ip: { max: 1, windowSeconds: 60 } } } });
    try {
      const client = await newClient();
      const via = async (xff) =>
        (await submitForm(limited, await openForm(limited, client), 'x@a.test', 'bad', { headers: { 'x-forwarded-for': xff } })).status;
      assert.notEqual(await via('1.1.1.1, 198.51.100.1'), 429);
      // Same real client, different forged prefix: still limited.
      assert.equal(await via('2.2.2.2, 198.51.100.1'), 429);
      // Another real client behind the proxy has its own limit.
      assert.notEqual(await via('198.51.100.2'), 429);
    } finally {
      await limited.stop();
    }
  });
});

describe('session events WebSocket', () => {
  let stack;
  before(async () => {
    const fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    stack = await startStack({ fake, options: { webSocket: { authTimeoutSeconds: 0.3, intervalSeconds: 0.1 } } });
    fake.setBackchannel(`${stack.base}/auth/backchannel-logout`);
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  test('successful subscription', async () => {
    const token = await stack.fake.accessToken({ sid: 'W1' });
    const c = connectWs(stack);
    await c.auth(token);
    await waitFor(() => c.messages.length);
    assert.deepEqual(c.messages[0], { type: 'subscribed', sid: 'W1', mode: 'online' });
    c.ws.close();
  });

  test('invalid token: close 4401', async () => {
    const c = connectWs(stack);
    await c.auth('not-a-jwt');
    assert.equal((await c.closed).code, 4401);
  });

  test('no auth message in time: close 4401', async () => {
    const c = connectWs(stack);
    await c.opened;
    assert.equal((await c.closed).code, 4401);
  });

  test('displaced user: session.revoked within 2 s, close 4001; other sessions unaffected', async () => {
    const a = connectWs(stack);
    const b = connectWs(stack);
    await a.auth(await stack.fake.accessToken({ sid: 'W2', sub: 'u2' }));
    await b.auth(await stack.fake.accessToken({ sid: 'W3', sub: 'u3' }));
    await waitFor(() => a.messages.length && b.messages.length);
    const started = Date.now();
    await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'W2', sub: 'u2', reason: 'superseded' });
    const closed = await a.closed;
    assert.ok(Date.now() - started < 2000);
    assert.equal(closed.code, 4001);
    assert.deepEqual(a.messages.at(-1), { type: 'session.revoked', sid: 'W2', reason: 'superseded' });
    await sleep(100);
    assert.equal(b.messages.length, 1, 'no message for the other session');
    b.ws.close();
  });

  test('reconnect with a revoked sid: immediate session.revoked with the original reason', async () => {
    const token = await stack.fake.accessToken({ sid: 'W4' });
    await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'W4', sub: 'u', reason: 'license_invalid' });
    const c = connectWs(stack);
    await c.auth(token);
    assert.equal((await c.closed).code, 4001);
    assert.deepEqual(c.messages[0], { type: 'session.revoked', sid: 'W4', reason: 'license_invalid' });
  });

  test('dead connection: closed after missed pongs', async () => {
    const c = connectWs(stack, { autoPong: false });
    await c.auth(await stack.fake.accessToken({ sid: 'W5' }));
    const closed = await c.closed;
    assert.ok([1006, 1005].includes(closed.code), `closed with ${closed.code}`);
  });

  test('mode notification to every connection', async () => {
    const c = connectWs(stack);
    await c.auth(await stack.fake.accessToken({ sid: 'W6' }));
    await waitFor(() => c.messages.length);
    stack.fake.setDown(true);
    await waitFor(() => c.messages.some((m) => m.type === 'mode' && m.mode === 'offline'));
    stack.fake.setDown(false);
    await waitFor(() => c.messages.some((m) => m.type === 'mode' && m.mode === 'online'));
    c.ws.close();
  });
  test('accept(): a socket from another WebSocket server is subscribed, revoked and counted', async () => {
    const other = new WebSocketServer({ noServer: true });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => other.handleUpgrade(req, socket, head, (ws) => stack.auth.internals.hub.accept(ws, req)));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/somewhere`);
      const messages = [];
      ws.on('message', (d) => messages.push(JSON.parse(String(d))));
      const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
      await new Promise((r) => ws.once('open', r));
      ws.send(JSON.stringify({ type: 'auth', access_token: await stack.fake.accessToken({ sid: 'W7', sub: 'u7' }) }));
      await waitFor(() => messages.length);
      assert.deepEqual(messages[0], { type: 'subscribed', sid: 'W7', mode: 'online' });
      assert.equal(stack.auth.internals.hub.connectionCount('W7'), 1);
      await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'W7', sub: 'u7', reason: 'logout' });
      assert.equal(await closed, 4001);
      assert.deepEqual(messages.at(-1), { type: 'session.revoked', sid: 'W7', reason: 'logout' });
    } finally {
      other.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
