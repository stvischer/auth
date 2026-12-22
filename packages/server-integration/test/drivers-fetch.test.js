// Fetch driver cases beyond the conformance suite (spec framework-drivers, design D2, D3).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigurationError } from '../src/index.js';
import { fetchAuth, honoAuth } from '../src/drivers/fetch.js';
import { startStack, waitFor } from './helpers.js';

describe('fetch driver', () => {
  let stack;
  before(async () => {
    stack = await startStack({ mount: async () => {} });
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  test('without remoteAddress the factory refuses to start and names the option', () => {
    assert.throws(
      () => fetchAuth(stack.auth, /** @type {any} */ ({})),
      (e) => e instanceof ConfigurationError && e.option === 'remoteAddress' && /remoteAddress/.test(e.message),
    );
    assert.throws(() => fetchAuth(stack.auth, /** @type {any} */ (undefined)), ConfigurationError);
  });

  test('honoAuth fills remoteAddress in itself', () => {
    assert.doesNotThrow(() => honoAuth(stack.auth));
  });

  test('other paths: null, and the body is left unread for the application', async () => {
    const a = fetchAuth(stack.auth, { remoteAddress: () => '127.0.0.1' });
    const request = new Request('http://app.example/api/orders', { method: 'POST', body: 'payload' });
    assert.equal(await a.handle(request), null);
    assert.equal(request.bodyUsed, false);
    assert.equal(await request.text(), 'payload');
  });

  test('auth paths answer with a Response; requireAuth hands back claims or the rejection', async () => {
    const a = fetchAuth(stack.auth, { remoteAddress: () => '127.0.0.1' });
    const status = await a.handle(new Request('http://app.example/auth/status'));
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('cache-control'), 'no-store');

    const denied = await a.requireAuth(new Request('http://app.example/api/x'));
    assert.equal(denied.ok, false);
    assert.equal(denied.ok === false && denied.response.status, 401);
    assert.match(denied.ok === false ? denied.response.headers.get('www-authenticate') : '', /invalid_token/);

    const token = await stack.fake.accessToken({ sid: 'X1', sub: 'x1' });
    const allowed = await a.requireAuth(new Request('http://app.example/api/x', { headers: { authorization: `Bearer ${token}` } }));
    assert.equal(allowed.ok && allowed.claims.sid, 'X1');
  });
});
