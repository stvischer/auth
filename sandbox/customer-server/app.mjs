// Routing for the sandbox customer server (design C3). This file is also the reference for
// using @stvischer/auth-server from plain Node `http`. It holds no auth logic: everything under
// /auth/ and every token check belongs to the package. The auth instance is passed in, so
// tests can use a fake (design C1).
import http from 'node:http';
import { createStaticHandler } from './static.mjs';

const SLOW_MAX_MS = 30_000;
const EVENTS_PATH = '/auth/events';
const VENDOR_PREFIX = '/vendor/auth-client/';

/**
 * @typedef {{ ok: true, claims: Record<string, any> }
 *   | { ok: false, status: number, headers?: Record<string, string>, body?: unknown }} VerifyResult
 * @typedef {{
 *   handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> | boolean,
 *   attach(server: http.Server, options: { path: string }): void,
 *   verifyRequest(req: http.IncomingMessage): Promise<VerifyResult>,
 *   close(): Promise<void>,
 * }} AuthServer  Assumed surface of @stvischer/auth-server (design C4).
 */

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(payload);
}

/** Writes the package's rejection exactly as it was returned (spec: auth errors are passed through). */
function sendAuthRejection(res, result) {
  const { status, headers = {}, body } = result;
  if (body === undefined || body === null) {
    res.writeHead(status, headers);
    res.end();
  } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
    res.writeHead(status, headers);
    res.end(body);
  } else {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  }
}

/**
 * @param {{
 *   config: { server: { instance: string, demoAppDir: string, clientDir: string } },
 *   auth: AuthServer,
 *   log?: (...args: unknown[]) => void,
 * }} options
 */
export function createCustomerServer({ config, auth, log = () => {} }) {
  const { instance, demoAppDir, clientDir } = config.server;
  const serveDemoApp = createStaticHandler(demoAppDir);
  const serveClient = createStaticHandler(clientDir);
  /** Timers of running /api/slow calls; exposed for tests. */
  const slowTimers = new Set();

  const api = {
    '/api/whoami': (req, res, claims) => {
      const { sub, sid, iss, amr, srv, exp } = claims;
      sendJson(res, 200, {
        sub,
        sid,
        iss,
        amr: Array.isArray(amr) ? amr : [],
        ...(srv !== undefined && { srv }),
        exp,
        expiresAt: typeof exp === 'number' ? new Date(exp * 1000).toISOString() : null,
        instance,
      });
    },
    '/api/slow': (req, res, claims, query) => {
      const raw = query.get('ms') ?? '';
      const ms = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!(ms >= 0 && ms <= SLOW_MAX_MS)) return sendJson(res, 400, { error: 'invalid_ms', max: SLOW_MAX_MS });
      const timer = setTimeout(() => {
        slowTimers.delete(timer);
        sendJson(res, 200, { waitedMs: ms, sub: claims.sub, sid: claims.sid, instance });
      }, ms);
      slowTimers.add(timer);
      // The client may abort (for example on forced logout): stop waiting, write nothing.
      res.on('close', () => {
        if (slowTimers.delete(timer)) clearTimeout(timer);
      });
    },
  };

  async function handleApi(req, res, pathname, query) {
    const route = api[pathname];
    if (!route) return sendJson(res, 404, { error: 'not_found' });
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
    const result = await auth.verifyRequest(req);
    if (!result.ok) return sendAuthRejection(res, result);
    return route(req, res, result.claims, query);
  }

  async function onRequest(req, res) {
    // Split the raw target ourselves: `new URL('//x', base)` would read the path as a host name,
    // and the static handler needs the path still percent-encoded.
    const target = req.url ?? '/';
    const q = target.indexOf('?');
    const pathname = q === -1 ? target : target.slice(0, q);
    const query = new URLSearchParams(q === -1 ? '' : target.slice(q + 1));

    if (pathname === '/healthz') return sendJson(res, 200, { ok: true, instance });
    if (pathname === '/auth' || pathname.startsWith('/auth/')) {
      if (await auth.handle(req, res)) return;
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(req, res, pathname, query);
    if (pathname.startsWith(VENDOR_PREFIX)) {
      if (await serveClient(req, res, pathname.slice(VENDOR_PREFIX.length))) return;
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (await serveDemoApp(req, res, pathname)) return;
    return sendJson(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((error) => {
      log('request failed', req.method, req.url, error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });

  // The session WebSocket belongs to the package; every other upgrade is refused.
  auth.attach(server, { path: EVENTS_PATH });
  server.on('upgrade', (req, socket) => {
    if ((req.url ?? '').split('?')[0] === EVENTS_PATH) return;
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });

  server.customer = { pendingSlowCalls: () => slowTimers.size };
  return server;
}
