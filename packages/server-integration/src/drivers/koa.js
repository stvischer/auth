// Koa driver (Koa 2 and 3) for @stvischer/auth-server (spec framework-drivers, design D2–D5).
//
//   const a = koaAuth(auth);
//   app.use(a.routes);                                   // before body parsers
//   router.get('/api/x', a.requireAuth(), (ctx) => { ctx.body = ctx.state.auth; });
//   a.attach(app.listen(8080));                          // session events WebSocket
import { fromNodeRequest } from '../neutral.js';
import { createDriverKit, nodeBodySource } from './shared.js';

/**
 * The parts of a Koa context the driver uses.
 * @typedef {{
 *   req: import('node:http').IncomingMessage,
 *   originalUrl: string,
 *   request: { body?: unknown },
 *   state: Record<string, any>,
 *   status: number,
 *   body: unknown,
 *   set: (headers: Record<string, string>) => void,
 * }} KoaContext
 * @typedef {(ctx: KoaContext, next: () => Promise<any>) => Promise<any>} KoaMiddleware
 */

/**
 * Writes a neutral response through Koa, so Koa middleware (loggers) sees it. The body is set
 * before the status: Koa turns a body set to null into 204 unless a status follows (design D4).
 * @param {KoaContext} ctx
 * @param {import('../http-util.js').NeutralResponse} response
 */
function respond(ctx, { status, headers, body }) {
  ctx.body = body;
  ctx.status = status;
  ctx.set(headers);
}

/**
 * @param {import('./shared.js').AuthServer} auth the instance returned by createAuthServer()
 * @returns {{ routes: KoaMiddleware, requireAuth: () => KoaMiddleware, attach: (server: import('node:http').Server, opts?: { path?: string }) => void }}
 */
export function koaAuth(auth) {
  const kit = createDriverKit(auth, 'koaAuth');

  /** Serves /auth/* and passes every other request on. */
  async function routes(ctx, next) {
    const source = nodeBodySource(ctx.req, ctx.request.body);
    const response = await auth.dispatch(fromNodeRequest(ctx.req, source, ctx.originalUrl));
    if (!response) return next();
    kit.noteResponse(source, response);
    respond(ctx, response);
  }

  /** Route guard: `ctx.state.auth` holds the claims; a failed check ends the request with the core's rejection. */
  function requireAuth() {
    return async (ctx, next) => {
      const result = await auth.verifyAuthorization(ctx.req.headers.authorization);
      if (!result.ok) return respond(ctx, kit.rejection(result));
      ctx.state.auth = result.claims;
      return next();
    };
  }

  return { routes, requireAuth, attach: kit.attach };
}
