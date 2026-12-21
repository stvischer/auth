// Spec session-events: delivery across customer server instances (Redis adapter).
// Needs TEST_REDIS_URL, e.g. redis://127.0.0.1:36379/0; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeLicenseServer } from './fake-license-server.js';
import { api, connectWs, login, startStack, waitFor } from './helpers.js';

const REDIS = process.env.TEST_REDIS_URL;

test(
  'two instances, one Redis: back-channel at instance 1 reaches the WebSocket on instance 2',
  { skip: REDIS ? false : 'TEST_REDIS_URL not set' },
  async () => {
    const fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    const { createClient } = await import('redis');
    const admin = createClient({ url: REDIS });
    await admin.connect();
    await admin.flushDb();
    const one = await startStack({ fake, options: { redisUrl: REDIS } });
    const two = await startStack({ fake, options: { redisUrl: REDIS } });
    try {
      await waitFor(() => one.auth.status().issuer && two.auth.status().issuer);
      const { tokens } = await login(one);
      const sid = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url')).sid;
      const ws = connectWs(two);
      await ws.auth(tokens.access_token);
      await waitFor(() => ws.messages.length);
      assert.equal((await api(two, tokens.access_token)).status, 200);

      assert.equal(await fake.sendBackchannel(`${one.base}/auth/backchannel-logout`, { sid, sub: 'x', reason: 'superseded' }), 200);
      assert.equal((await ws.closed).code, 4001);
      assert.deepEqual(ws.messages.at(-1), { type: 'session.revoked', sid, reason: 'superseded' });
      // The denylist is shared: instance 2 rejects the token too.
      assert.equal((await api(two, tokens.access_token)).body.error, 'session_revoked');
    } finally {
      await one.stop({ keepFake: true });
      await two.stop();
      await admin.quit();
    }
  },
);

test('authorization codes work across instances', { skip: REDIS ? false : 'TEST_REDIS_URL not set' }, async () => {
  const fake = await startFakeLicenseServer();
  fake.addAccount('alice@a.test', 'sandbox');
  const one = await startStack({ fake, options: { redisUrl: REDIS } });
  const two = await startStack({ fake, options: { redisUrl: REDIS } });
  try {
    await waitFor(() => one.auth.status().issuer);
    const { newClient, openForm, submitForm, exchange } = await import('./helpers.js');
    const client = await newClient();
    const form = await openForm(one, client);
    // Form shown by instance 1, submitted to and exchanged at instance 2 (same SERVER_ID and secret).
    const submitted = await submitForm(two, form, 'alice@a.test', 'sandbox');
    assert.ok(submitted.code);
    const r = await exchange(two, client, submitted.code, { redirectUri: `${one.publicUrl}/callback` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.access_token);
    // The redirect URI stays bound to the code.
    const other = await submitForm(one, await openForm(one, client), 'alice@a.test', 'sandbox');
    const mismatch = await exchange(two, client, other.code, { redirectUri: `${two.publicUrl}/callback` });
    assert.equal(mismatch.status, 400);
  } finally {
    await one.stop({ keepFake: true });
    await two.stop();
  }
});
