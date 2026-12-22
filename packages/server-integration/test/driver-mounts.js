// How the conformance suite mounts each driver: the same application (auth endpoints, a guarded
// GET /api/whoami that returns the claims, 404 elsewhere, the session WebSocket) in every framework.
// Variants marked `parsed` put the framework's body parsers in front of the driver; the scenarios
// that need an unparsed body (413, malformed JSON) skip them, because there the parser answers first.
import { bodyParser } from '@koa/bodyparser';
import fastifyWebSocket from '@fastify/websocket';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import express from 'express';
import Fastify from 'fastify';
import Koa from 'koa';
import { expressAuth } from '../src/drivers/express.js';
import { fastifyAuth } from '../src/drivers/fastify.js';
import { fetchAuth, honoAuth } from '../src/drivers/fetch.js';
import { koaAuth } from '../src/drivers/koa.js';
import { mountPlainHttp } from './helpers.js';

/**
 * @typedef {{ name: string, parsed?: boolean,
 *   mount: (ctx: { server: import('node:http').Server, auth: any }) => Promise<(() => Promise<void>) | void> }} DriverVariant
 */

/** Express 5, with `trust proxy` on: the driver must ignore it (spec: client IP independent of the framework). */
function mountExpress({ parsers = false } = {}) {
  return async ({ server, auth }) => {
    const a = expressAuth(auth);
    const app = express();
    app.set('trust proxy', true);
    if (parsers) app.use(express.json(), express.urlencoded({ extended: false }));
    app.use(a.routes);
    app.get('/api/whoami', a.requireAuth(), (req, res) => res.json(req.auth));
    server.on('request', app);
    a.attach(server, { path: '/auth/events' });
  };
}

/** Koa 3, with `proxy` on: the driver must ignore it. */
function mountKoa({ parsers = false } = {}) {
  return async ({ server, auth }) => {
    const a = koaAuth(auth);
    const app = new Koa({ proxy: true });
    if (parsers) app.use(bodyParser());
    app.use(a.routes);
    const guard = a.requireAuth();
    app.use(async (ctx, next) => {
      if (ctx.method !== 'GET' || ctx.path !== '/api/whoami') return next();
      return guard(ctx, async () => {
        ctx.body = ctx.state.auth;
      });
    });
    server.on('request', app.callback());
    a.attach(server, { path: '/auth/events' });
  };
}

/**
 * Fastify 5 on the stack's server, with `trustProxy` on: the driver must ignore it. With
 * `websocket`, @fastify/websocket is registered first and serves an echo route at /ws.
 */
function mountFastify({ websocket = false } = {}) {
  return async ({ server, auth }) => {
    const app = Fastify({
      trustProxy: true,
      serverFactory: (handler) => server.on('request', handler),
    });
    if (websocket) {
      await app.register(fastifyWebSocket);
      app.get('/ws', { websocket: true }, (socket) => socket.on('message', (m) => socket.send(`echo:${m}`)));
    }
    await app.register(fastifyAuth, { auth });
    app.get('/api/whoami', { preHandler: app.requireAuth }, async (request) => request.auth);
    await app.ready();
  };
}

/** A plain Fetch handler on @hono/node-server's request listener; the address comes from the Node request. */
async function mountFetch({ server, auth }) {
  const a = fetchAuth(auth, { remoteAddress: (request, env) => env.incoming.socket.remoteAddress });
  const handler = async (request, env) => {
    const response = await a.handle(request, env);
    if (response) return response;
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/api/whoami') {
      const r = await a.requireAuth(request);
      return r.ok ? Response.json(r.claims) : r.response;
    }
    return new Response('not found', { status: 404 });
  };
  server.on('request', getRequestListener(handler));
  a.attach(server, { path: '/auth/events' });
}

/** Hono on @hono/node-server. */
async function mountHono({ server, auth }) {
  const h = honoAuth(auth);
  const app = new Hono();
  app.use(h.routes);
  app.get('/api/whoami', h.requireAuth(), (c) => c.json(c.get('auth')));
  server.on('request', getRequestListener(app.fetch));
  h.attach(server, { path: '/auth/events' });
}

/** @type {DriverVariant[]} */
export const DRIVERS = [
  { name: 'http', mount: mountPlainHttp },
  { name: 'express', mount: mountExpress() },
  { name: 'express+parsers', parsed: true, mount: mountExpress({ parsers: true }) },
  { name: 'koa', mount: mountKoa() },
  { name: 'koa+parsers', parsed: true, mount: mountKoa({ parsers: true }) },
  { name: 'fastify', mount: mountFastify() },
  { name: 'fastify+websocket', mount: mountFastify({ websocket: true }) },
  { name: 'fetch', mount: mountFetch },
  { name: 'hono', mount: mountHono },
];
