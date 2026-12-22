// Assembles the license server: database, keys, OIDC provider, sync endpoints, outbox worker,
// and one Node `http` request handler in front of them.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { resolveOptions } from './config.js';
import { createDatabase, migrate } from './db/index.js';
import { loadSigningKeys, publicJwk } from './keys.js';
import { createMetrics } from './metrics.js';
import { deleteExpired } from './oidc/adapter.js';
import { createProvider } from './oidc/provider.js';
import { createOutboxWorker } from './outbox.js';
import { ERRORS, LICENSE_SERVER_PATHS } from './protocol.js';
import { createRateLimiter } from './rate-limit.js';
import * as repo from './repository.js';
import { createServerIdentity, ServerIdentityError } from './server-identity.js';
import { createSessionService, SESSION_REVOKED } from './sessions.js';
import { createSigner } from './signer.js';
import { safeEqual, verifyClientSecret } from './passwords.js';
import { createSyncHandlers, HttpError } from './sync.js';

const MAX_JSON_BODY = 2 * 1024 * 1024;

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BODY) throw new HttpError(413, ERRORS.INVALID_REQUEST, 'request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, ERRORS.INVALID_REQUEST, 'body must be JSON');
  }
}

/** HTTP Basic client authentication for the non-OAuth endpoints. */
async function authenticateClient(pool, req) {
  const header = req.headers.authorization ?? '';
  const challenge = { 'www-authenticate': 'Basic realm="license-server"' };
  if (!header.startsWith('Basic ')) throw new HttpError(401, ERRORS.INVALID_CLIENT, 'client authentication required', challenge);
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1) throw new HttpError(401, ERRORS.INVALID_CLIENT, 'malformed client credentials', challenge);
  // RFC 6749 2.3.1: id and secret are form-urlencoded before Basic encoding.
  const clientId = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' '));
  const secret = decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' '));
  const client = await repo.findClient(pool, clientId);
  if (!client || !verifyClientSecret(secret, client.clientSecret)) {
    throw new HttpError(401, ERRORS.INVALID_CLIENT, 'invalid client credentials', challenge);
  }
  return client;
}

/**
 * Creates (but does not start listening) a license server.
 * @param {import('./config.js').LicenseServerOptions & { runMigrations?: boolean, fetchImpl?: typeof fetch }} rawOptions
 */
export async function createLicenseServer(rawOptions) {
  const options = resolveOptions(rawOptions);
  const { log } = options;
  if (options.allowInsecureLocalhost) {
    log('WARNING: allowInsecureLocalhost is on. http:// is accepted for *.localhost. Never use this in production.');
  }

  const pool = await createDatabase(options.databaseUrl);
  if (rawOptions.runMigrations !== false) await migrate(pool, { log });

  const signingKeys = await loadSigningKeys(options.keysDir, { overlapSeconds: options.keyRotationOverlapSeconds });
  const signer = await createSigner({ issuer: options.issuer, signingJwk: signingKeys[0] });
  const metrics = createMetrics();
  const events = new EventEmitter();

  let redis = null;
  if (options.redisUrl) {
    const { createClient } = await import('redis');
    redis = createClient({ url: options.redisUrl });
    redis.on('error', (error) => log('redis error', error.message));
    await redis.connect();
  }
  const publish = async (type, payload) => {
    events.emit(type, payload);
    metrics.inc('events_published_total', { type });
    if (redis) await redis.publish(`license:${type}`, JSON.stringify(payload)).catch((e) => log('redis publish failed', e.message));
  };

  let outbox;
  const sessions = createSessionService({ pool, onCommitted: () => outbox?.wake() });
  const identity = createServerIdentity({ pool, clockDriftAlertMs: options.clockDriftAlertMs, onAlert: options.onAlert, metrics, log });
  const rateLimiter = createRateLimiter();
  const provider = createProvider({ options, pool, signingKeys, sessions, identity, rateLimiter, metrics });
  outbox = createOutboxWorker({ pool, signer, publish, options, onAlert: options.onAlert, metrics, log, fetchImpl: rawOptions.fetchImpl });
  const sync = createSyncHandlers({ pool, provider, signer, sessions, options, metrics });
  const providerCallback = provider.callback();

  const routes = {
    [`GET ${LICENSE_SERVER_PATHS.LEASE}`]: sync.lease,
    [`GET ${LICENSE_SERVER_PATHS.ACCOUNTS}`]: sync.accounts,
    [`POST ${LICENSE_SERVER_PATHS.OFFLINE_EVENTS}`]: sync.offlineEvents,
    [`POST ${LICENSE_SERVER_PATHS.SESSION_LOGOUT}`]: sync.logout,
  };

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      try {
        await pool.query('SELECT 1');
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 503, { ok: false, error: error.message });
      }
    }
    if (req.method === 'GET' && url.pathname === '/metrics') {
      // Off unless a token is configured; the counters name customers and servers.
      if (!options.metricsToken) return sendJson(res, 404, { error: 'not_found' });
      const presented = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
      if (!safeEqual(presented, options.metricsToken)) {
        return sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer realm="metrics"' });
      }
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      return res.end(metrics.render());
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) {
      try {
        const client = await authenticateClient(pool, req);
        const server = await identity.check(req.headers, client);
        const body = req.method === 'POST' ? await readJson(req) : undefined;
        return sendJson(res, 200, await route({ client, server, query: url.searchParams, body }));
      } catch (error) {
        if (error instanceof HttpError || error instanceof ServerIdentityError) {
          return sendJson(res, error.status, { error: error.error, error_description: error.description }, /** @type {any} */ (error).headers ?? {});
        }
        log('request failed', req.method, url.pathname, error);
        return sendJson(res, 500, { error: 'server_error' });
      }
    }
    // Every client of this server is confidential (customer servers): a token request without
    // client authentication is `invalid_client` (spec oidc-provider), not the library's invalid_request.
    if (req.method === 'POST' && url.pathname === '/token' && !req.headers.authorization) {
      return sendJson(
        res,
        401,
        { error: ERRORS.INVALID_CLIENT, error_description: 'client authentication required' },
        {
          'www-authenticate': 'Basic realm="license-server"',
        },
      );
    }
    return providerCallback(req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log('unhandled', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
    });
  });

  let cleanupTimer = null;

  return {
    options,
    pool,
    provider,
    sessions,
    events,
    metrics,
    outbox,
    signer,
    /** Public JWKS, as published at the jwks_uri. */
    jwks: { keys: signingKeys.map(publicJwk) },
    handle,
    server,
    /** Subscribe to committed `session.revoked` events (the session events channel). */
    onSessionRevoked(listener) {
      events.on(SESSION_REVOKED, listener);
      return () => events.off(SESSION_REVOKED, listener);
    },
    async listen(port = 3000, host) {
      outbox.start();
      cleanupTimer = setInterval(() => {
        deleteExpired(pool).catch((e) => log('cleanup failed', e.message));
      }, options.cleanupIntervalSeconds * 1000);
      cleanupTimer.unref();
      await new Promise((resolve) => server.listen(port, host, () => resolve(undefined)));
      return server.address();
    },
    async close() {
      clearInterval(cleanupTimer);
      await outbox.stop();
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(() => resolve(undefined)));
        server.closeAllConnections();
        await closed;
      }
      if (redis) await redis.quit().catch(() => {});
      await pool.end();
    },
  };
}
