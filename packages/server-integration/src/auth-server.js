// createAuthServer(): the framework-neutral core of @stvischer/auth-server (design D2, D6, D7, D11, D13).
// Endpoints are served by `dispatch(request)` on a neutral request (design D1 of http-drivers) and,
// for plain Node `http`, by `handle(req, res)` (true when handled). The WebSocket is mounted by
// `attach()`, and routes are protected with `verifyRequest(req)` or `verifyAuthorization(header)`.
// The framework drivers in ./drivers/ sit on top of `dispatch`.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { decodeJwt, jwtVerify } from 'jose';
import { CentralError, CentralUnavailableError, createCentralClient } from './central.js';
import { createMemoryCodeStore, createRedisCodeStore, createRequestSigner, newCode } from './codes.js';
import { resolveOptions } from './config.js';
import { createCredentialStore, createSqliteAdapter } from './credentials.js';
import { createEventsHub } from './events-ws.js';
import { createCircuitBreaker } from './health.js';
import {
  bearer,
  bearerChallenge,
  bearerToken,
  clientIp,
  createTrustedProxies,
  errorResponse,
  htmlResponse,
  HttpError,
  jsonResponse,
  normalizeIp,
  readBody,
  writeNodeResponse,
} from './http-util.js';
import { fromNodeRequest } from './neutral.js';
import { createRateLimiter } from './rate-limit.js';
import { createLeaseManager } from './lease.js';
import { renderErrorPage, renderLoginForm } from './login-page.js';
import { BACKCHANNEL_LOGOUT_EVENT, CLAIMS, CUSTOMER_SERVER_PATHS as PATHS, ERRORS, MODES, REVOCATION_REASONS, TOKEN_TYPES, WS_MESSAGES } from './protocol.js';
import { createEventBus, createMemorySessionStore, createRedisSessionStore } from './session-store.js';
import { createStateDir } from './state.js';
import { createTokenService, loadOfflineKey, TokenError } from './tokens.js';

const RUNTIME_FILE = 'runtime.json';
const CREDENTIALS_FILE = 'credentials.sqlite';
const THUMBPRINT = /^[A-Za-z0-9_-]{43}$/;

const s256 = (verifier) => createHash('sha256').update(verifier).digest('base64url');

/**
 * @param {import('./config.js').AuthServerOptions} rawOptions
 */
export async function createAuthServer(rawOptions) {
  const options = resolveOptions(rawOptions);
  const { log, serverId, offlineLogin, publicUrl } = options;
  if (options.allowInsecureLocalhost) {
    log('WARNING: allowInsecureLocalhost is on. http:// is accepted for *.localhost. Never use this in production.');
  }

  const state = createStateDir(options.stateDir);
  await state.ensure();
  const central = createCentralClient({ options, state });
  await central.loadCache();
  const offlineKey = await loadOfflineKey(state);
  const tokens = createTokenService({ options, central, offlineKey });
  const lease = createLeaseManager({ options, central, state, log });
  await lease.load();

  /** Persistent runtime state (mode, journal, recovery bookkeeping). */
  const runtime = {
    mode: MODES.ONLINE,
    offlineSince: null,
    recoveredAt: null,
    syncVersion: 0,
    lastSync: null,
    journal: [],
    offlineLoginSessions: {},
    /** The customer's central offline login switch (spec offline-fallback); value null = unknown. */
    centralOfflineLogin: null,
    ...(await state.readJson(RUNTIME_FILE, {})),
  };
  if (!runtime.centralOfflineLogin) {
    // No stored state: fall back to the claim of the stored lease, if it has one.
    const claims = lease.claims;
    runtime.centralOfflineLogin =
      typeof claims?.offline_login === 'boolean'
        ? { value: claims.offline_login, source: 'lease', at: new Date(claims.iat * 1000).toISOString() }
        : { value: null, source: null, at: null };
  }
  let persistChain = Promise.resolve();
  const persist = () => {
    persistChain = persistChain.then(() => state.writeJson(RUNTIME_FILE, runtime)).catch((e) => log('saving state failed', e.message));
    return persistChain;
  };

  // ---------- Redis (optional) ----------
  let redis = null;
  if (options.redisUrl) {
    const { createClient } = await import('redis');
    const publisher = createClient({ url: options.redisUrl });
    publisher.on('error', (e) => log('redis error', e.message));
    await publisher.connect();
    const subscriber = publisher.duplicate();
    subscriber.on('error', (e) => log('redis error', e.message));
    await subscriber.connect();
    redis = { publisher, subscriber };
  }
  const prefix = `auth-server:${serverId}`;
  // A revoked session's central token can still be presented for offline continuation for up to
  // offlineSessionMaxAge, so revocations are kept that long (plus one access-token lifetime).
  const revocationTtl = options.offlineSessionMaxAgeSeconds + options.accessTokenTtlSeconds + options.leewaySeconds;
  const sessions = redis
    ? createRedisSessionStore({ redis: redis.publisher, prefix, ttlSeconds: revocationTtl })
    : await createMemorySessionStore({ state, ttlSeconds: revocationTtl });
  const codes = redis ? createRedisCodeStore(redis.publisher, prefix) : createMemoryCodeStore();
  const bus = await createEventBus({ redis, channel: `${prefix}:events`, log });
  const formSigner = createRequestSigner(`${options.clientSecret}\u0000${serverId}`);
  const rateLimit = createRateLimiter();
  const trustedProxies = createTrustedProxies(options.trustedProxies);
  let warnedUntrustedProxy = false;
  /** The end user's IP; says once when a proxy we don't trust sends X-Forwarded-For (all its users then share one limit). */
  const endUserIp = (req) => {
    const ip = clientIp(req, trustedProxies);
    if (!warnedUntrustedProxy && req.headers['x-forwarded-for'] && ip === normalizeIp(req.remoteAddress)) {
      const remote = ip;
      if (!trustedProxies.check(remote, remote.includes(':') ? 'ipv6' : 'ipv4')) {
        warnedUntrustedProxy = true;
        log(`X-Forwarded-For from ${remote} ignored: it is not in trustedProxies. Behind a reverse proxy, add it, or all users share one rate limit.`);
      }
    }
    return ip;
  };
  const seenJti = new Map();
  const replayCheck = (jti, ttlSeconds) => {
    const now = Date.now();
    if (seenJti.size > 50_000) for (const [k, v] of seenJti) if (v < now) seenJti.delete(k);
    if ((seenJti.get(jti) ?? 0) > now) return false;
    seenJti.set(jti, now + ttlSeconds * 1000);
    return true;
  };

  // ---------- credential store ----------
  let credentials = null;
  if (offlineLogin) {
    const adapter = options.credentialStore ?? (await createSqliteAdapter(state.path(CREDENTIALS_FILE)));
    credentials = createCredentialStore({ adapter, serverId, storeKey: options.offlineStoreKey ?? '', log });
    await credentials.checkServerId();
  } else {
    // Offline login switched off: no password hashes may remain (spec offline-fallback).
    const adapter = options.credentialStore ?? (existsSync(state.path(CREDENTIALS_FILE)) ? await createSqliteAdapter(state.path(CREDENTIALS_FILE)) : null);
    if (adapter) {
      const stored = await adapter.list();
      if (stored.length) log(`offline login is off: deleting ${stored.length} stored credential(s)`);
      await adapter.deleteAll();
      if (!options.credentialStore) await adapter.close();
    }
  }

  // ---------- central offline login switch ----------
  // Offline login works only when the local option and the customer's central switch are on.
  // An unknown central switch (older license server without the lease claim) counts as on.
  const offlineLoginEffective = () => credentials !== null && runtime.centralOfflineLogin.value !== false;
  let purgePending = false;

  async function purgeCredentials() {
    try {
      await credentials.deleteAll();
      purgePending = false;
    } catch (error) {
      // Offline login stays off regardless; the next signal tries again.
      purgePending = true;
      log('deleting stored credentials failed', error.message);
    }
  }

  /** Takes a newer signal for the central switch: lease claim, relay answer or account sync. */
  async function noteCentralOfflineLogin(value, source) {
    if (typeof value !== 'boolean') return;
    const previous = runtime.centralOfflineLogin.value;
    runtime.centralOfflineLogin = { value, source, at: new Date().toISOString() };
    if (value !== previous) await persist();
    if (!credentials || value) return;
    if (previous !== false) {
      log(
        'offline login is on here (offlineLogin: true) but switched off for this customer at the license server: offline sign-in is disabled, stored credentials are deleted',
      );
      purgePending = true;
    }
    if (purgePending) await purgeCredentials();
  }

  if (credentials && runtime.centralOfflineLogin.value === false) {
    // Last known central state is off: nothing may stay stored, also after a restart.
    const stored = await credentials.list().catch(() => []);
    if (stored.length) log(`offline login is switched off for this customer at the license server: deleting ${stored.length} stored credential(s)`);
    await purgeCredentials();
  }

  // ---------- revocation and verification ----------

  async function revokeSession(sid, reason, sub) {
    await sessions.revoke(sid, { reason, sub });
    await bus.publish({ type: 'revoke', sid, reason });
  }

  /**
   * Core check behind verifyRequest and the WebSocket.
   * @returns {Promise<{ ok: boolean, claims?: Record<string, any>, kind?: string, error?: string, description?: string, revoked?: string, sid?: string }>}
   */
  async function verifyToken(token) {
    let verified;
    try {
      verified = await tokens.verifyAccessToken(token);
    } catch (error) {
      if (error instanceof TokenError) return { ok: false, error: ERRORS.INVALID_TOKEN, description: error.description };
      throw error;
    }
    const { claims, kind } = verified;
    const reason = await sessions.revokedReason(claims.sid);
    if (reason) return { ok: false, error: ERRORS.SESSION_REVOKED, revoked: reason, sid: claims.sid };
    const cutoff = await sessions.getCutoff(claims.sub);
    const started = (claims[CLAIMS.AUTH_TIME] ?? claims.iat) * 1000;
    if (cutoff && cutoff.sid !== claims.sid && started < cutoff.at) {
      return { ok: false, error: ERRORS.SESSION_REVOKED, revoked: REVOCATION_REASONS.SUPERSEDED, sid: claims.sid };
    }
    await sessions.noteSession(claims.sub, claims.sid, started);
    return { ok: true, claims, kind };
  }

  /** Checks the value of an `Authorization` header. The result is what verifyRequest returns. */
  async function verifyAuthorization(header) {
    const token = bearerToken(header);
    if (!token) {
      return {
        ok: false,
        status: 401,
        headers: { 'www-authenticate': bearerChallenge(ERRORS.INVALID_TOKEN, 'missing bearer token') },
        body: { error: ERRORS.INVALID_TOKEN, error_description: 'missing bearer token' },
      };
    }
    const result = await verifyToken(token);
    if (result.ok) return { ok: true, claims: result.claims };
    return {
      ok: false,
      status: 401,
      headers: { 'www-authenticate': bearerChallenge(result.error, result.description ?? result.revoked) },
      body: { error: result.error, ...(result.description && { error_description: result.description }), ...(result.revoked && { reason: result.revoked }) },
    };
  }

  /** @param {{ headers: Record<string, any> }} req a Node request or anything with lower-case headers */
  const verifyRequest = (req) => verifyAuthorization(req.headers?.authorization);

  // ---------- mode, lease, sync, recovery ----------

  let lastLeaseFetch = 0;
  let lastAccountSync = 0;
  let reauthTimer = null;
  let maintenanceRunning = false;

  async function syncAccounts() {
    if (!credentials) return;
    // Tried while the central switch is off too: that is how switching it back on is noticed.
    let res;
    try {
      res = await central.accounts(runtime.syncVersion ?? 0);
    } catch (error) {
      if (error instanceof CentralError && error.error === 'offline_login_disabled') {
        lastAccountSync = Date.now();
        await noteCentralOfflineLogin(false, 'sync');
        return;
      }
      throw error;
    }
    await noteCentralOfflineLogin(true, 'sync');
    for (const account of res.accounts ?? []) {
      const record = await credentials.get(account.sub);
      if (!record) continue;
      if (account.disabled || account.credentials_version !== record.credentialsVersion) {
        await credentials.delete(account.sub);
        log(`stored credentials of ${account.sub} removed (${account.disabled ? 'account disabled' : 'password changed centrally'})`);
      }
    }
    runtime.syncVersion = res.version ?? runtime.syncVersion;
    runtime.lastSync = new Date().toISOString();
    lastAccountSync = Date.now();
    await persist();
  }

  async function uploadJournal() {
    if (!runtime.journal.length && !runtime.pendingPeriod) return;
    const payload = { events: runtime.journal, ...(runtime.pendingPeriod ?? {}) };
    const sent = runtime.journal.length;
    const res = await central.uploadJournal(payload);
    runtime.journal = runtime.journal.slice(sent);
    runtime.pendingPeriod = null;
    await persist();
    for (const sid of res.revokeOffline ?? []) await revokeSession(sid, REVOCATION_REASONS.SUPERSEDED);
    log(`offline journal uploaded (${sent} event(s))`);
  }

  function scheduleReauth() {
    clearTimeout(reauthTimer);
    if (!runtime.recoveredAt) return;
    const due = Date.parse(runtime.recoveredAt) + options.reauthGraceSeconds * 1000 - Date.now();
    reauthTimer = setTimeout(
      async () => {
        const sids = Object.keys(runtime.offlineLoginSessions);
        runtime.offlineLoginSessions = {};
        await persist();
        for (const sid of sids) await bus.publish({ type: 'reauth', sid });
      },
      Math.max(0, due),
    );
    reauthTimer.unref?.();
  }

  /** Lease, account sync and journal, run after successful health checks while online. */
  async function maintenance(force = false) {
    if (maintenanceRunning || breaker.mode !== MODES.ONLINE) return;
    maintenanceRunning = true;
    try {
      if (runtime.journal.length || runtime.pendingPeriod) await uploadJournal().catch((e) => log('journal upload failed', e.message));
      if (force || Date.now() - lastLeaseFetch >= options.leaseFetchIntervalSeconds * 1000) {
        await lease.fetch().then(
          (claims) => {
            lastLeaseFetch = Date.now();
            return noteCentralOfflineLogin(claims.offline_login, 'lease');
          },
          (e) => log('lease fetch failed', e.message),
        );
      }
      if (credentials && (force || Date.now() - lastAccountSync >= options.accountSyncIntervalSeconds * 1000)) {
        await syncAccounts().catch((e) => log('account sync failed', e.message));
      }
    } finally {
      maintenanceRunning = false;
    }
  }

  const breaker = createCircuitBreaker({
    check: async () => {
      await central.check();
      queueMicrotask(() => maintenance().catch(() => {}));
    },
    intervalSeconds: options.healthCheck.intervalSeconds,
    failuresToOffline: options.healthCheck.failuresToOffline,
    successesToOnline: options.healthCheck.successesToOnline,
    initialMode: runtime.mode,
    log,
    onChange(mode) {
      runtime.mode = mode;
      if (mode === MODES.OFFLINE) {
        runtime.offlineSince = new Date().toISOString();
        // A new outage ends the previous recovery's grace time. Offline-login sessions keep working
        // offline and are told to sign in again after the grace time of the next recovery.
        runtime.recoveredAt = null;
        clearTimeout(reauthTimer);
      } else {
        runtime.recoveredAt = new Date().toISOString();
        if (runtime.offlineSince) runtime.pendingPeriod = { offlineSince: runtime.offlineSince, onlineAt: runtime.recoveredAt };
        runtime.offlineSince = null;
        scheduleReauth();
        maintenance(true).catch(() => {});
      }
      persist();
      bus.publish({ type: 'mode', mode }).catch(() => {});
    },
  });

  // ---------- WebSocket ----------

  const hub = createEventsHub({
    options,
    log,
    getMode: () => breaker.mode,
    authenticate: async (token) => {
      const r = await verifyToken(token);
      return r.ok ? r : { ok: false, revoked: r.revoked, sid: r.sid };
    },
  });
  bus.subscribe((event) => {
    if (event.type === 'revoke') hub.revoke(event.sid, event.reason);
    else if (event.type === 'reauth') hub.notify(event.sid, { type: WS_MESSAGES.REAUTH_REQUIRED, sid: event.sid });
    else if (event.type === 'mode') hub.broadcastMode(event.mode);
  });

  // ---------- login front ----------

  const publicOrigin = new URL(publicUrl).origin;
  function redirectAllowed(uri) {
    try {
      const u = new URL(uri);
      if (u.hash) return false;
      return u.origin === publicOrigin || options.redirectUris.includes(uri);
    } catch {
      return false;
    }
  }

  /** @returns {import('./http-util.js').NeutralResponse} */
  function redirectTo(redirectUri, params) {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
    return { status: 303, headers: { location: url.href, 'cache-control': 'no-store' }, body: null };
  }

  /**
   * @param {any} request
   * @param {{ error?: string, username?: string, status?: number }} [opts]
   */
  function showForm(request, opts = {}) {
    const { error, username, status = 200 } = opts;
    return htmlResponse(
      status,
      renderLoginForm({
        requestId: formSigner.sign(request),
        csrf: request.csrf,
        error,
        username,
        offline: breaker.mode === MODES.OFFLINE,
        theme: options.loginForm,
      }),
    );
  }

  async function getAuthorize(req) {
    const { query } = req;
    const redirectUri = query.get('redirect_uri');
    if (!redirectUri || !redirectAllowed(redirectUri)) {
      return htmlResponse(400, renderErrorPage('Sign-in error', 'The application sent an unregistered redirect address (invalid_request).'));
    }
    const challenge = query.get('code_challenge');
    if (query.get('response_type') !== 'code' || !challenge || query.get('code_challenge_method') !== 'S256' || !THUMBPRINT.test(challenge)) {
      return htmlResponse(400, renderErrorPage('Sign-in error', 'invalid_request: response_type=code with a PKCE S256 code_challenge is required.'));
    }
    const ofk = query.get('ofk') ?? undefined;
    if (ofk !== undefined && !THUMBPRINT.test(ofk)) {
      return htmlResponse(400, renderErrorPage('Sign-in error', 'invalid_request: ofk must be a JWK thumbprint.'));
    }
    return showForm({
      redirectUri,
      state: query.get('state') ?? undefined,
      clientId: query.get('client_id') ?? undefined,
      challenge,
      ofk,
      csrf: randomBytes(16).toString('base64url'),
    });
  }

  async function issueCode(request, tokenResponse, meta) {
    const code = newCode();
    await codes.put(
      code,
      { tokens: tokenResponse, challenge: request.challenge, redirectUri: request.redirectUri, clientId: request.clientId, ...meta },
      options.authorizationCodeTtlSeconds,
    );
    return redirectTo(request.redirectUri, { code, state: request.state });
  }

  async function onlineLogin(req, request, username, password) {
    let response;
    try {
      response = await central.relayLogin({ username, password, ofk: request.ofk, endUserIp: endUserIp(req) });
    } catch (error) {
      if (error instanceof CentralUnavailableError) {
        breaker.reportFailure(error);
        return showForm(request, { error: 'The login service is temporarily unavailable. Please try again in a moment.', username, status: 503 });
      }
      if (error instanceof CentralError) {
        if (error.error === ERRORS.INVALID_GRANT) return showForm(request, { error: 'Wrong e-mail or password.', username, status: 401 });
        if (error.error === ERRORS.RATE_LIMITED) return showForm(request, { error: 'Too many attempts. Please wait a minute.', username, status: 429 });
        // License and server errors end the login: the application gets the OAuth error code.
        return redirectTo(request.redirectUri, { error: error.error, error_description: error.description, state: request.state });
      }
      throw error;
    }
    const at = decodeJwt(response.access_token);
    const id = response.id_token ? decodeJwt(response.id_token) : {};
    await sessions.noteSession(at.sub, at.sid, (at[CLAIMS.AUTH_TIME] ?? at.iat) * 1000);
    // The switch from this answer applies to this login already: nothing is stored when it is off.
    await noteCentralOfflineLogin(response.offline_login, 'login');
    if (offlineLoginEffective()) {
      try {
        await credentials.save({
          sub: at.sub,
          email: id.email ?? username,
          password,
          claims: { email: id.email ?? username, name: id.name ?? '' },
          credentialsVersion: response.credentials_version ?? 1,
        });
      } catch (error) {
        log('storing credentials failed', error.message);
      }
    }
    const { credentials_version: _cv, offline_login: _ol, ...tokenResponse } = response;
    return issueCode(request, { ...tokenResponse, mode: MODES.ONLINE }, {});
  }

  async function offlineLoginFlow(req, request, username, password) {
    if (!offlineLoginEffective()) {
      return redirectTo(request.redirectUri, {
        error: ERRORS.CENTRAL_LOGIN_UNAVAILABLE,
        error_description: 'Sign-in is unavailable while the central login service is unreachable.',
        state: request.state,
      });
    }
    if (!lease.valid()) {
      return redirectTo(request.redirectUri, {
        error: ERRORS.LICENSE_UNAVAILABLE,
        error_description: 'No valid license lease: offline sign-in is not allowed.',
        state: request.state,
      });
    }
    const record = await credentials.verify(username, password);
    if (record === undefined) {
      return showForm(request, {
        error: 'Your first sign-in on this server needs the central login service, which is unreachable right now. Please try again later.',
        username,
        status: 503,
      });
    }
    if (!record) return showForm(request, { error: 'Wrong e-mail or password.', username, status: 401 });

    // Offline single session (design D11.4): this login revokes the account's older sessions.
    const now = Date.now();
    const sid = `off_${randomBytes(18).toString('base64url')}`;
    const sub = record.sub;
    await sessions.setCutoff(sub, { at: now, sid });
    const maxSessions = Math.max(1, lease.claims?.max_sessions ?? 1);
    const known = (await sessions.sessionsOf(sub)).filter((s) => s.sid !== sid).sort((a, b) => b.at - a.at);
    for (const s of known.slice(Math.max(0, maxSessions - 1))) {
      await revokeSession(s.sid, REVOCATION_REASONS.SUPERSEDED, sub);
      runtime.journal.push({ type: 'revoke', sub, sid: s.sid, at: new Date(now).toISOString(), reason: REVOCATION_REASONS.SUPERSEDED });
    }
    await sessions.noteSession(sub, sid, now);
    runtime.journal.push({ type: 'login', sub, sid, at: new Date(now).toISOString() });
    runtime.offlineLoginSessions[sid] = { sub, at: now };
    await persist();

    const authTime = Math.floor(now / 1000);
    const claims = {
      sub,
      sid,
      [CLAIMS.AUTH_TIME]: authTime,
      [CLAIMS.CUSTOMER_ID]: lease.claims.customer_id,
      [CLAIMS.LICENSE_ID]: lease.claims.license_id,
      [CLAIMS.SERVER_ID]: serverId,
      ...(request.ofk && { [CLAIMS.OFFLINE_KEY]: request.ofk }),
      offline_login: true,
    };
    const { token, expiresIn } = await tokens.issueOfflineToken(claims);
    const idToken = await tokens.issueOfflineIdToken({ sub, sid, claims: record.claims, authTime });
    log(`offline login of ${sub}`);
    return issueCode(request, { access_token: token, token_type: 'Bearer', expires_in: expiresIn, id_token: idToken, mode: MODES.OFFLINE }, {});
  }

  async function postAuthorize(req) {
    const body = await readBody(req.body, req.headers['content-type']);
    const request = formSigner.verify(body.request_id);
    if (!request || body.csrf !== request.csrf) {
      return htmlResponse(400, renderErrorPage('Sign-in expired', 'This sign-in page has expired. Please go back to the application and try again.'));
    }
    const username = String(body.username ?? '')
      .trim()
      .toLowerCase();
    const password = String(body.password ?? '');
    if (!username || !password) return showForm(request, { error: 'Please enter your e-mail and password.', username, status: 400 });
    const ip = endUserIp(req);
    if (!rateLimit(`account:${username}`, options.rateLimits.account) || !rateLimit(`ip:${ip}`, options.rateLimits.ip)) {
      return showForm(request, { error: 'Too many attempts. Please wait a minute.', username, status: 429 });
    }
    if (breaker.mode === MODES.OFFLINE) return offlineLoginFlow(req, request, username, password);
    return onlineLogin(req, request, username, password);
  }

  async function postToken(req) {
    const body = await readBody(req.body, req.headers['content-type']);
    if (body.grant_type === 'authorization_code') {
      const entry = typeof body.code === 'string' ? await codes.take(body.code) : null;
      if (!entry) throw new HttpError(400, ERRORS.INVALID_GRANT, 'authorization code is invalid, expired or already used');
      if (typeof body.code_verifier !== 'string' || s256(body.code_verifier) !== entry.challenge) {
        throw new HttpError(400, ERRORS.INVALID_GRANT, 'code_verifier does not match');
      }
      if (body.redirect_uri !== entry.redirectUri) throw new HttpError(400, ERRORS.INVALID_GRANT, 'redirect_uri does not match');
      if (entry.clientId && body.client_id && body.client_id !== entry.clientId) throw new HttpError(400, ERRORS.INVALID_GRANT, 'client_id does not match');
      return jsonResponse(200, entry.tokens);
    }
    if (body.grant_type === 'refresh_token') {
      if (typeof body.refresh_token !== 'string' || !body.refresh_token) throw new HttpError(400, ERRORS.INVALID_REQUEST, 'refresh_token is required');
      if (breaker.mode === MODES.OFFLINE) {
        throw new HttpError(503, ERRORS.CENTRAL_UNAVAILABLE, 'the central login service is unreachable; use offline continuation');
      }
      try {
        const response = await central.refresh(body.refresh_token);
        const { credentials_version: _cv, offline_login: _ol, ...rest } = response;
        return jsonResponse(200, { ...rest, mode: MODES.ONLINE });
      } catch (error) {
        if (error instanceof CentralUnavailableError) {
          breaker.reportFailure(error);
          throw new HttpError(503, ERRORS.CENTRAL_UNAVAILABLE, 'the central login service is unreachable; use offline continuation');
        }
        if (error instanceof CentralError) {
          throw new HttpError(
            error.status === 401 ? 400 : error.status,
            error.error === ERRORS.INVALID_CLIENT ? 'server_error' : error.error,
            error.description,
          );
        }
        throw error;
      }
    }
    throw new HttpError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  async function postOfflineToken(req) {
    const body = await readBody(req.body, req.headers['content-type']);
    if (typeof body.access_token !== 'string') throw new HttpError(400, ERRORS.INVALID_REQUEST, 'access_token is required');
    // Without a lease nothing works offline, not even token checks (there may be no JWKS yet either).
    if (breaker.mode === MODES.OFFLINE && !lease.valid()) throw new HttpError(503, ERRORS.LICENSE_UNAVAILABLE, 'no valid license lease');
    let verified;
    try {
      verified = await tokens.verifyAccessToken(body.access_token, { ignoreExpiration: true });
    } catch (error) {
      if (error instanceof TokenError) throw new HttpError(401, ERRORS.INVALID_TOKEN, error.description);
      throw error;
    }
    const { claims, kind } = verified;
    const isOfflineLogin = kind === 'offline' && claims.offline_login === true;
    const now = Date.now();
    let capAt;

    if (breaker.mode === MODES.ONLINE) {
      // Recovered: continued sessions refresh centrally again; offline-login sessions get a grace time.
      const graceEnd = runtime.recoveredAt ? Date.parse(runtime.recoveredAt) + options.reauthGraceSeconds * 1000 : 0;
      if (!isOfflineLogin) throw new HttpError(409, ERRORS.CENTRAL_AVAILABLE, 'the central login service is available; refresh normally');
      if (now >= graceEnd) throw new HttpError(401, ERRORS.REAUTH_REQUIRED, 'please sign in again');
      capAt = Math.floor(graceEnd / 1000);
    }
    if (!lease.valid()) throw new HttpError(503, ERRORS.LICENSE_UNAVAILABLE, 'no valid license lease');
    try {
      await tokens.verifyProof(body.proof, {
        ofk: claims[CLAIMS.OFFLINE_KEY],
        htu: `${publicUrl}${PATHS.OFFLINE_TOKEN}`,
        seenJti: replayCheck,
      });
    } catch (error) {
      if (error instanceof TokenError) throw new HttpError(401, ERRORS.INVALID_TOKEN, error.description);
      throw error;
    }
    const reason = await sessions.revokedReason(claims.sid);
    const cutoff = await sessions.getCutoff(claims.sub);
    const started = (claims[CLAIMS.AUTH_TIME] ?? claims.iat) * 1000;
    if (reason || (cutoff && cutoff.sid !== claims.sid && started < cutoff.at)) {
      throw new HttpError(401, ERRORS.SESSION_REVOKED, reason ?? REVOCATION_REASONS.SUPERSEDED);
    }
    if (now - started > options.offlineSessionMaxAgeSeconds * 1000) {
      throw new HttpError(401, ERRORS.REAUTH_REQUIRED, 'the session is too old to continue offline');
    }
    await sessions.noteSession(claims.sub, claims.sid, started);
    const { token, expiresIn } = await tokens.issueOfflineToken(claims, { expiresAt: capAt });
    return jsonResponse(200, { access_token: token, token_type: 'Bearer', expires_in: expiresIn, mode: breaker.mode });
  }

  async function postLogout(req) {
    const body = await readBody(req.body, req.headers['content-type']);
    let sid;
    let sub;
    const token = bearer(req) ?? body.access_token;
    if (typeof token === 'string') {
      try {
        const { claims } = await tokens.verifyAccessToken(token, { ignoreExpiration: true });
        ({ sid, sub } = claims);
      } catch {}
    }
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : undefined;
    if (!sid && !refreshToken) throw new HttpError(400, ERRORS.INVALID_REQUEST, 'an access token or refresh_token is required');
    let relayed = false;
    if (breaker.mode === MODES.ONLINE && (refreshToken || (sid && !sid.startsWith('off_')))) {
      try {
        await central.logout({ refreshToken, sid });
        relayed = true;
      } catch (error) {
        if (error instanceof CentralUnavailableError) breaker.reportFailure(error);
        else log('logout relay failed', error.message);
      }
    }
    if (sid) {
      await revokeSession(sid, REVOCATION_REASONS.LOGOUT, sub);
      if (!relayed) {
        runtime.journal.push({ type: 'logout', sub, sid, at: new Date().toISOString() });
        delete runtime.offlineLoginSessions[sid];
        await persist();
      }
    }
    return jsonResponse(200, { ok: true, relayed });
  }

  async function postBackchannelLogout(req) {
    const body = await readBody(req.body, req.headers['content-type']);
    try {
      const { payload } = await jwtVerify(body.logout_token, central.getKey, {
        issuer: options.issuer,
        audience: options.clientId,
        typ: TOKEN_TYPES.LOGOUT,
        algorithms: ['ES256', 'RS256'],
        clockTolerance: options.leewaySeconds,
      });
      if (!payload.events?.[BACKCHANNEL_LOGOUT_EVENT] || typeof payload.sid !== 'string' || payload.nonce !== undefined) {
        throw new Error('not a logout token');
      }
      if (payload.jti && !replayCheck(`bcl:${payload.jti}`, 300)) {
        return jsonResponse(200, { ok: true, duplicate: true });
      }
      await revokeSession(payload.sid, payload.reason ?? REVOCATION_REASONS.REVOKED, payload.sub);
      return jsonResponse(200, { ok: true });
    } catch (error) {
      log('back-channel logout rejected:', error.message);
      return jsonResponse(400, { error: ERRORS.INVALID_REQUEST, error_description: 'invalid logout token' });
    }
  }

  function status() {
    return {
      mode: breaker.mode,
      issuer: central.discovery?.issuer ?? null,
      configuredIssuer: options.issuer,
      serverId,
      offlineLogin: offlineLoginEffective(),
      centralOfflineLogin: { ...runtime.centralOfflineLogin },
      offlineSince: runtime.offlineSince,
      recoveredAt: runtime.recoveredAt,
      lease: lease.status(),
      lastSync: runtime.lastSync,
      journalPending: runtime.journal.length,
      health: breaker.status(),
    };
  }

  const routes = {
    [`GET ${PATHS.AUTHORIZE}`]: getAuthorize,
    [`POST ${PATHS.AUTHORIZE}`]: postAuthorize,
    [`POST ${PATHS.TOKEN}`]: postToken,
    [`POST ${PATHS.OFFLINE_TOKEN}`]: postOfflineToken,
    [`POST ${PATHS.LOGOUT}`]: postLogout,
    [`POST ${PATHS.BACKCHANNEL_LOGOUT}`]: postBackchannelLogout,
    [`GET ${PATHS.STATUS}`]: () => jsonResponse(200, status()),
  };
  const ownedPaths = new Set(Object.keys(routes).map((r) => r.slice(r.indexOf(' ') + 1)));

  /**
   * Serves the package's endpoints from a neutral request. Returns null for paths it doesn't own.
   * Every error becomes a response here, so no driver hands one to a framework error handler.
   * @param {import('./neutral.js').NeutralRequest} req
   * @returns {Promise<import('./http-util.js').NeutralResponse | null>}
   */
  async function dispatch(req) {
    if (!ownedPaths.has(req.path)) return null;
    const route = routes[`${req.method} ${req.path}`] ?? (req.method === 'HEAD' && req.path === PATHS.STATUS ? routes[`GET ${PATHS.STATUS}`] : null);
    if (!route) return jsonResponse(405, { error: 'method_not_allowed' });
    try {
      return await route(req);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      log('request failed', req.method, req.path, error);
      return jsonResponse(500, { error: 'server_error' });
    }
  }

  /** Handles the package's endpoints on plain Node `http`. Returns false for paths it doesn't own. */
  async function handle(req, res) {
    const response = await dispatch(fromNodeRequest(req, { stream: req }));
    if (!response) return false;
    if (!res.headersSent) writeNodeResponse(res, response);
    return true;
  }

  // Start in the background: creating the integration never waits for the license server.
  breaker.start();
  // After a restart while online, resume the pending re-auth notices. Never while offline: they belong to
  // the next recovery (a restart during an outage would otherwise fire them at once, to no one).
  if (breaker.mode === MODES.ONLINE && runtime.recoveredAt && Object.keys(runtime.offlineLoginSessions).length) scheduleReauth();
  if (breaker.mode === MODES.OFFLINE) log('starting in offline mode (from saved state)');

  let closed = false;
  return {
    handle,
    dispatch,
    verifyRequest,
    verifyAuthorization,
    attach: (server, opts) => hub.attach(server, opts),
    status,
    get mode() {
      return breaker.mode;
    },
    /** Low-level access for tests and adapters. */
    internals: { breaker, lease, sessions, credentials, hub, runtime, tokens, central, maintenance, revokeSession, log },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(reauthTimer);
      await breaker.stop();
      await hub.close();
      await bus.close();
      await sessions.close();
      await persist();
      await credentials?.close();
      if (redis) {
        await redis.subscriber.quit().catch(() => {});
        await redis.publisher.quit().catch(() => {});
      }
    },
  };
}
