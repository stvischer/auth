// Fastify 5 plugin for @stvischer/auth-server (spec framework-drivers, design D2, D5, D6).
//
//   await app.register(fastifyAuth, { auth });           // after @fastify/websocket, if used
//   app.get('/api/x', { preHandler: app.requireAuth }, (request) => request.auth);
//
// The plugin skips Fastify's encapsulation for its decorators (`request.auth`, `app.requireAuth`)
// and registers the auth routes in a child context of their own, where Fastify's body parsers are
// replaced by one that hands the raw bytes to the core.
import { errorResponse, HttpError, jsonResponse, MAX_BODY_BYTES } from '../http-util.js';
import { neutralRequest } from '../neutral.js';
import { CUSTOMER_SERVER_PATHS as PATHS } from '../protocol.js';
import { createDriverKit } from './shared.js';

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
const ROUTE_PATHS = Object.values(PATHS).filter((p) => p !== PATHS.EVENTS);

/**
 * @param {any} reply a Fastify reply
 * @param {import('../http-util.js').NeutralResponse} response
 */
const send = (reply, { status, headers, body }) =>
  reply
    .code(status)
    .headers(headers)
    .send(body ?? undefined);

/**
 * @param {any} fastify the Fastify instance the plugin is registered on
 * @param {{ auth: import('./shared.js').AuthServer, webSocket?: boolean }} opts
 */
export async function fastifyAuth(fastify, opts) {
  const { auth, webSocket = true } = opts ?? /** @type {any} */ ({});
  const kit = createDriverKit(auth, 'fastifyAuth');

  fastify.decorateRequest('auth', null);
  /** preHandler: `request.auth` holds the claims; a failed check ends the request with the core's rejection. */
  fastify.decorate('requireAuth', async function requireAuth(request, reply) {
    const result = await auth.verifyAuthorization(request.headers.authorization);
    if (!result.ok) return send(reply, kit.rejection(result));
    request.auth = result.claims;
  });

  const useFastifyWebSocket = webSocket && Boolean(fastify.websocketServer);

  fastify.register(async (child) => {
    // The core parses every auth body itself (64 KiB, JSON or urlencoded, otherwise 415).
    child.removeAllContentTypeParsers();
    child.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES }, (request, body, done) => done(null, body));
    // Fastify's own errors before the handler (e.g. a body over the limit) in the core's error format.
    child.setErrorHandler((error, request, reply) => {
      const status = error.statusCode ?? 500;
      if (status === 413) return send(reply, errorResponse(new HttpError(413, 'invalid_request', 'request body too large')));
      if (status >= 400 && status < 500) return send(reply, errorResponse(new HttpError(status, 'invalid_request', error.message)));
      auth.internals?.log?.('fastifyAuth: request failed', error);
      return send(reply, jsonResponse(500, { error: 'server_error' }));
    });

    const handler = async (request, reply) => {
      const body = Buffer.isBuffer(request.body) ? { buffer: request.body } : null;
      const response = await auth.dispatch(neutralRequest(request.method, request.raw.url, request.headers, request.raw.socket?.remoteAddress, body));
      // Every route here is an auth path, so the core always answers.
      return send(reply, response ?? jsonResponse(404, { error: 'not_found' }));
    };
    for (const url of ROUTE_PATHS) child.route({ method: METHODS, url, handler, exposeHeadRoute: false });

    // With @fastify/websocket, upgrades go through Fastify's router: /auth/events becomes a route.
    if (useFastifyWebSocket) child.get(PATHS.EVENTS, { websocket: true }, (socket, request) => auth.internals.hub.accept(socket, request.raw));
  });

  if (webSocket && !useFastifyWebSocket) kit.attach(fastify.server, { path: PATHS.EVENTS });
}

// Like fastify-plugin: the decorators belong to the instance the plugin is registered on.
fastifyAuth[Symbol.for('skip-override')] = true;
fastifyAuth[Symbol.for('fastify.display-name')] = '@stvischer/auth-server/fastify';
