// Fastify plugin cases beyond the conformance suite (spec framework-drivers, design D2, D6).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fastifyWebSocket from '@fastify/websocket';
import Fastify from 'fastify';
import WebSocket from 'ws';
import { fastifyAuth } from '../src/drivers/fastify.js';
import { connectWs, startStack, waitFor } from './helpers.js';

function mount({ websocket = false, pluginOptions = {} } = {}) {
  return async ({ server, auth }) => {
    const app = Fastify({ serverFactory: (handler) => server.on('request', handler) });
    if (websocket) {
      await app.register(fastifyWebSocket);
      app.get('/ws', { websocket: true }, (socket) => socket.on('message', (m) => socket.send(`echo:${m}`)));
    }
    await app.register(fastifyAuth, { auth, ...pluginOptions });
    // An application route outside the plugin keeps Fastify's JSON parser.
    app.post('/api/echo', async (request) => ({ got: request.body }));
    await app.ready();
  };
}

describe('fastify plugin with @fastify/websocket', () => {
  let stack;
  before(async () => {
    stack = await startStack({ mount: mount({ websocket: true }) });
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  test('/auth/events is served by the integration and /ws by the app', async () => {
    const c = connectWs(stack);
    await c.auth(await stack.fake.accessToken({ sid: 'F1', sub: 'f1' }));
    await waitFor(() => c.messages.length);
    assert.equal(c.messages[0].type, 'subscribed');

    const ws = new WebSocket(`${stack.base.replace('http', 'ws')}/ws`);
    await once(ws, 'open');
    ws.send('hi');
    const [data] = await once(ws, 'message');
    assert.equal(String(data), 'echo:hi');
    ws.close();
    c.ws.close();
  });

  test('an application JSON route outside the plugin still parses JSON', async () => {
    const res = await fetch(`${stack.base}/api/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    assert.deepEqual(await res.json(), { got: { a: 1 } });
  });
});

describe('fastify plugin with webSocket: false', () => {
  let stack;
  before(async () => {
    stack = await startStack({ mount: mount({ pluginOptions: { webSocket: false } }) });
    await waitFor(() => stack.auth.status().issuer);
  });
  after(() => stack?.stop());

  test('no upgrade listener is attached', () => {
    assert.equal(stack.server.listenerCount('upgrade'), 0);
  });

  test('fastifyAuth without an auth instance fails registration', async () => {
    const app = Fastify();
    await assert.rejects(app.register(fastifyAuth, /** @type {any} */ ({})).ready(), /createAuthServer/);
  });
});
