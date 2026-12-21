import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CLAIMS, createFakeAuth } from './fake-auth.mjs';
import { request, startServer, upgrade, waitFor } from './helpers.mjs';

let ctx;
before(async () => {
  ctx = await startServer({ auth: createFakeAuth({ mode: 'offline' }) });
});
after(() => ctx.stop());

const bearer = (token) => ({ authorization: `Bearer ${token}` });

test('/healthz answers 200 even when auth reports offline', async () => {
  const res = await request(ctx.port, '/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, instance: 'customer-a' });
  assert.equal(ctx.auth.calls.handle.includes('GET /healthz'), false);
});

test('everything under /auth/ is handed to the package', async () => {
  const status = await request(ctx.port, '/auth/status');
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(status.body).mode, 'offline');

  const form = await request(ctx.port, '/auth/authorize?response_type=code');
  assert.equal(form.body, '<form>fake login</form>');

  const unknown = await request(ctx.port, '/auth/not-a-package-route', { method: 'POST' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(JSON.parse(unknown.body), { error: 'not_found' });
  assert.ok(ctx.auth.calls.handle.includes('POST /auth/not-a-package-route'));
});

test('WebSocket upgrades: /auth/events goes to attach, other paths get 404', async () => {
  assert.deepEqual(ctx.auth.calls.attach, ['/auth/events']);
  assert.equal(await upgrade(ctx.port, '/auth/events'), 'HTTP/1.1 418 Fake WebSocket');
  assert.equal(await upgrade(ctx.port, '/auth/events?x=1'), 'HTTP/1.1 418 Fake WebSocket');
  assert.equal(await upgrade(ctx.port, '/other'), 'HTTP/1.1 404 Not Found');
});

test('whoami returns the token fields and the instance', async () => {
  const res = await request(ctx.port, '/api/whoami', { headers: bearer('good') });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    sub: CLAIMS.sub,
    sid: CLAIMS.sid,
    iss: CLAIMS.iss,
    amr: [],
    srv: CLAIMS.srv,
    exp: CLAIMS.exp,
    expiresAt: new Date(CLAIMS.exp * 1000).toISOString(),
    instance: 'customer-a',
  });
});

test('whoami with an offline token shows amr and leaves out srv', async () => {
  const body = JSON.parse((await request(ctx.port, '/api/whoami', { headers: bearer('offline') })).body);
  assert.deepEqual(body.amr, ['offline']);
  assert.equal(body.iss, 'http://customer-a.localhost');
  assert.equal('srv' in body, false);
});

test('auth rejections are passed through unchanged', async () => {
  const missing = await request(ctx.port, '/api/whoami');
  assert.equal(missing.status, 401);
  assert.equal(missing.headers['www-authenticate'], 'Bearer');

  const revoked = await request(ctx.port, '/api/whoami', { headers: bearer('revoked') });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers['www-authenticate'], 'Bearer error="session_revoked"');
  assert.equal(revoked.headers['x-fake'], 'kept');
  assert.deepEqual(JSON.parse(revoked.body), { error: 'session_revoked' });

  const invalid = await request(ctx.port, '/api/whoami', { headers: bearer('other-customer') });
  assert.equal(invalid.headers['www-authenticate'], 'Bearer error="invalid_token"');
  assert.equal(invalid.body, 'plain text body');
});

test('other methods on the API get 405 with Allow: GET, without verifying', async () => {
  const before = ctx.auth.calls.verifyRequest;
  const res = await request(ctx.port, '/api/whoami', { method: 'POST', headers: bearer('good') });
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, 'GET');
  assert.equal(ctx.auth.calls.verifyRequest, before);
});

test('unknown API route is a JSON 404', async () => {
  const res = await request(ctx.port, '/api/nope', { headers: bearer('good') });
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'not_found' });
});

test('slow waits the requested time', async () => {
  const started = Date.now();
  const res = await request(ctx.port, '/api/slow?ms=200', { headers: bearer('good') });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - started >= 190);
  assert.equal(JSON.parse(res.body).waitedMs, 200);
});

test('slow rejects values out of range without waiting', async () => {
  for (const ms of ['60000', '30001', '-1', '1.5', 'abc', '']) {
    const started = Date.now();
    const res = await request(ctx.port, `/api/slow?ms=${ms}`, { headers: bearer('good') });
    assert.equal(res.status, 400, `ms=${ms}`);
    assert.equal(JSON.parse(res.body).error, 'invalid_ms');
    assert.ok(Date.now() - started < 1000);
  }
  assert.equal((await request(ctx.port, '/api/slow?ms=0', { headers: bearer('good') })).status, 200);
});

test('slow answers a revoked token immediately, not after the wait', async () => {
  const started = Date.now();
  const res = await request(ctx.port, '/api/slow?ms=10000', { headers: bearer('revoked') });
  assert.equal(res.status, 401);
  assert.equal(res.headers['www-authenticate'], 'Bearer error="session_revoked"');
  assert.ok(Date.now() - started < 1000);
});

test('an aborted slow call releases its timer', async () => {
  const controller = new AbortController();
  const pending = request(ctx.port, '/api/slow?ms=10000', { headers: bearer('good'), signal: controller.signal });
  await waitFor(() => ctx.server.customer.pendingSlowCalls() === 1);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await waitFor(() => ctx.server.customer.pendingSlowCalls() === 0);
});

test('a throwing auth instance gives a 500, not a crash', async () => {
  const auth = createFakeAuth();
  auth.verifyRequest = async () => {
    throw new Error('boom');
  };
  const other = await startServer({ auth });
  try {
    const res = await request(other.port, '/api/whoami', { headers: bearer('good') });
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.body), { error: 'internal' });
  } finally {
    await other.stop();
  }
});
