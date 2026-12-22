// Express driver cases that have no plain-http counterpart (spec framework-drivers, design D2).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { expressAuth } from '../src/drivers/express.js';
import { startStack, waitFor } from './helpers.js';

describe('express driver', () => {
  let stack;
  before(async () => {
    stack = await startStack({
      mount: async ({ server, auth }) => {
        const a = expressAuth(auth);
        const app = express();
        // A middleware that drains the body without leaving a parsed object behind.
        app.use(async (req, res, next) => {
          if (req.headers['x-drain']) for await (const _ of req);
          next();
        });
        app.use(a.routes);
        app.use((req, res) => res.status(404).send('app 404'));
        server.on('request', app);
      },
    });
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  const post = (headers, body = 'grant_type=refresh_token&refresh_token=x') =>
    fetch(`${stack.base}/auth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });

  test('a body drained by other middleware: 400 invalid_request, logged once', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await post({ 'x-drain': '1' });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'invalid_request', error_description: 'request body was consumed before the auth driver' });
    }
    assert.equal(stack.logs.filter((l) => l.includes('read by other middleware')).length, 1);
  });

  test('express.raw(): a Buffer body is read with the core rules', async () => {
    const fresh = await startStack({
      fake: stack.fake,
      mount: async ({ server, auth }) => {
        const a = expressAuth(auth);
        const app = express();
        app.use(express.raw({ type: '*/*' }));
        app.use(a.routes);
        server.on('request', app);
      },
    });
    try {
      const res = await fetch(`${fresh.base}/auth/token`, { method: 'POST', headers: { 'content-type': 'application/xml' }, body: '<x/>' });
      assert.equal(res.status, 415);
    } finally {
      await fresh.stop({ keepFake: true });
    }
  });

  test('requests outside /auth/ reach the application', async () => {
    const res = await fetch(`${stack.base}/auth-not/token`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'app 404');
  });

  test('expressAuth() without an auth instance', () => {
    assert.throws(() => expressAuth(/** @type {any} */ ({})), /createAuthServer/);
  });
});
