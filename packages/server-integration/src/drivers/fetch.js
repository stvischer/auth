// Fetch-API driver for @stvischer/auth-server on Node (spec framework-drivers, design D2–D5):
// `(Request) => Response | null` for Web-standard handlers, and a Hono helper.
//
//   const a = fetchAuth(auth, { remoteAddress: (request) => … });
//   const response = (await a.handle(request)) ?? appHandler(request);
//   const r = await a.requireAuth(request);             // { ok: true, claims } | { ok: false, response }
//
//   const h = honoAuth(auth);                           // on @hono/node-server
//   app.use(h.routes);
//   app.get('/api/x', h.requireAuth(), (c) => c.json(c.get('auth')));
import { ConfigurationError } from '../config.js';
import { neutralRequest } from '../neutral.js';
import { createDriverKit } from './shared.js';

/**
 * @typedef {(request: Request, ...args: any[]) => string | null | undefined} RemoteAddress
 *   The client's connection address for a request. The Fetch API has no socket, so it has to come
 *   from the platform; X-Forwarded-For is then evaluated under `trustedProxies` as usual.
 */

/** @param {import('../http-util.js').NeutralResponse} response */
const toFetchResponse = ({ status, headers, body }) => new Response(body, { status, headers });

/**
 * @param {import('./shared.js').AuthServer} auth the instance returned by createAuthServer()
 * @param {{ remoteAddress: RemoteAddress }} opts
 */
export function fetchAuth(auth, opts) {
  const kit = createDriverKit(auth, 'fetchAuth');
  const remoteAddress = opts?.remoteAddress;
  if (typeof remoteAddress !== 'function') {
    // Without it every user would share one rate-limit bucket (spec: fetch handler without a socket).
    throw new ConfigurationError(
      'fetchAuth needs the option remoteAddress: (request) => string, the client connection address. Hono on @hono/node-server: use honoAuth().',
      'remoteAddress',
    );
  }

  /**
   * Serves /auth/*. Returns null for every other path, without touching the request body.
   * Extra arguments are passed on to `remoteAddress` (for example a framework context).
   * @param {Request} request
   * @returns {Promise<Response | null>}
   */
  async function handle(request, ...args) {
    const url = new URL(request.url);
    const body = request.body ? { stream: /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (request.body)) } : null;
    const response = await auth.dispatch(
      neutralRequest(request.method, `${url.pathname}${url.search}`, request.headers, remoteAddress(request, ...args), body),
    );
    return response && toFetchResponse(response);
  }

  /**
   * Checks the request's bearer token. On failure, `response` is the core's rejection, unchanged.
   * @param {Request} request
   * @returns {Promise<{ ok: true, claims: Record<string, any> } | { ok: false, response: Response }>}
   */
  async function requireAuth(request) {
    const result = await auth.verifyAuthorization(request.headers.get('authorization') ?? undefined);
    if (result.ok) return { ok: true, claims: result.claims };
    return { ok: false, response: toFetchResponse(kit.rejection(result)) };
  }

  return { handle, requireAuth, attach: kit.attach };
}

/** The connection address @hono/node-server puts on the context (the same as its getConnInfo()). */
const honoNodeAddress = (request, c) => {
  const bindings = c?.env?.server ?? c?.env;
  return bindings?.incoming?.socket?.remoteAddress ?? null;
};

/**
 * Hono (4 and 5) on @hono/node-server. Pass `remoteAddress` for other Node adapters.
 * @param {import('./shared.js').AuthServer} auth
 * @param {{ remoteAddress?: (request: Request, c: any) => string | null | undefined }} [opts]
 */
export function honoAuth(auth, opts = {}) {
  const driver = fetchAuth(auth, { remoteAddress: opts.remoteAddress ?? honoNodeAddress });
  return {
    /** Middleware: serves /auth/* and passes every other request on. */
    routes: async (c, next) => {
      const response = await driver.handle(c.req.raw, c);
      if (response) return response;
      await next();
    },
    /** Route guard: `c.get('auth')` holds the claims; a failed check returns the core's rejection. */
    requireAuth: () => async (c, next) => {
      const result = await driver.requireAuth(c.req.raw);
      if ('response' in result) return result.response;
      c.set('auth', result.claims);
      await next();
    },
    attach: driver.attach,
  };
}
