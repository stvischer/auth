// Express 5 driver for @stvischer/auth-server (spec framework-drivers, design D2–D5).
//
//   const a = expressAuth(auth);
//   app.use(a.routes);                                   // at the root, before body parsers
//   app.get('/api/x', a.requireAuth(), (req, res) => res.json(req.auth));
//   a.attach(app.listen(8080));                          // session events WebSocket
import { writeNodeResponse } from '../http-util.js';
import { fromNodeRequest } from '../neutral.js';
import { createDriverKit, nodeBodySource } from './shared.js';

/**
 * @typedef {import('node:http').IncomingMessage & { originalUrl?: string, body?: unknown, auth?: Record<string, any> }} ExpressRequest
 * @typedef {import('node:http').ServerResponse} ExpressResponse
 * @typedef {(error?: unknown) => void} NextFunction
 * @typedef {(req: ExpressRequest, res: ExpressResponse, next: NextFunction) => Promise<void>} Middleware
 */

/**
 * @param {import('./shared.js').AuthServer} auth the instance returned by createAuthServer()
 * @returns {{ routes: Middleware, requireAuth: () => Middleware, attach: (server: import('node:http').Server, opts?: { path?: string }) => void }}
 */
export function expressAuth(auth) {
  const kit = createDriverKit(auth, 'expressAuth');

  /** Serves /auth/* and passes every other request on. Responses are written with the Node methods (design D4). */
  async function routes(req, res, next) {
    try {
      const source = nodeBodySource(req, req.body);
      const response = await auth.dispatch(fromNodeRequest(req, source, req.originalUrl ?? req.url));
      if (!response) return next();
      kit.noteResponse(source, response);
      if (!res.headersSent) writeNodeResponse(res, response);
    } catch (error) {
      next(error);
    }
  }

  /** Route guard: `req.auth` holds the claims; a failed check ends the request with the core's rejection. */
  function requireAuth() {
    return async (req, res, next) => {
      try {
        const result = await auth.verifyAuthorization(req.headers.authorization);
        if (!result.ok) return writeNodeResponse(res, kit.rejection(result));
        req.auth = result.claims;
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  return { routes, requireAuth, attach: kit.attach };
}
