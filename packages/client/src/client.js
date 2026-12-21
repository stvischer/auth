// @stvischer/auth-client: login (Authorization Code + PKCE at the customer server), in-memory access
// tokens, refresh with offline continuation, session events WebSocket, forced logout, and
// multi-tab coordination (design D10, D11, D12; docs/protocol.md section 8).
import { createPkce, decodeJwt, generateOfflineKey, publicJwk, randomString, signProof, thumbprint } from './crypto.js';
import { AuthError, NotAuthenticated, SessionRevoked } from './errors.js';
import { EventBus } from './events.js';
import { CLOSE_CODES, CUSTOMER_SERVER_PATHS as PATHS, ERRORS, MODES, REVOCATION_REASONS, WS_MESSAGES } from './protocol.js';
import { defaultStorage } from './storage.js';
import { chooseCoordinator } from './tabs.js';

const KEYS = Object.freeze({
  REFRESH_TOKEN: 'refresh_token',
  OFFLINE_KEY: 'offline_key',
  SESSION: 'session',
  PENDING_LOGIN: 'pending_login',
});

/** A redirect login started in another tab this recently counts as "at the same time": wait for it. */
const PENDING_LOGIN_FRESH_MS = 15 * 1000;
/** Waiting for another tab's login ends this long after that login started. */
const PENDING_LOGIN_WINDOW_MS = 2 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5000;

/**
 * @typedef {{
 *   serverUrl: string,
 *   clientId: string,
 *   redirectUri?: string,
 *   storage?: import('./storage.js').StorageAdapter,
 *   fetch?: typeof fetch,
 *   WebSocket?: typeof WebSocket,
 *   tabs?: boolean | object,
 *   authorize?: (url: string) => Promise<string>,
 *   navigate?: (url: string) => void,
 *   sessionEvents?: boolean,
 *   refreshSkewSeconds?: number,
 *   modePollIntervalSeconds?: number,
 *   reconnect?: { baseMs?: number, maxMs?: number },
 *   followerTimeoutMs?: number,
 *   helloTimeoutMs?: number,
 * }} AuthClientOptions
 */

/**
 * @typedef {{
 *   sid: string,
 *   user: Record<string, any>,
 *   accessToken: string,
 *   expiresAt: number,
 *   refreshAt: number,
 *   offlineLogin: boolean,
 * }} SharedSession
 */

/** @param {AuthClientOptions} options */
export function createAuthClient(options) {
  return new AuthClient(options);
}

export class AuthClient {
  /** The event bus (design D10). */
  events = new EventBus();

  /** Resolves once the startup state is known (restored session, or none). */
  ready;

  #o;
  #fetch;
  #storage;
  #coordinator;
  #tabId = randomString(9);
  #serverUrl;
  /** @type {SharedSession | null} */
  #session = null;
  /** @type {string} */
  #mode = MODES.ONLINE;
  #refreshing = null;
  #restoring = null;
  #clearing = Promise.resolve();
  /** @type {Set<{ reject: (e: Error) => void, controller: AbortController }>} */
  #pending = new Set();
  /** @type {Map<string, { failedToken: string, resolve: Function, reject: Function }>} */
  #waiters = new Map();
  #helloReply = null;
  #ws = null;
  #wsAttempts = 0;
  #wsRefreshFirst = false;
  #timers = { refresh: null, reconnect: null, poll: null };
  #closed = false;

  /** @param {AuthClientOptions} options */
  constructor(options) {
    if (!options?.serverUrl) throw new TypeError('serverUrl (the customer server) is required');
    if (!options.clientId) throw new TypeError('clientId is required');
    const browser = typeof window !== 'undefined' && typeof location !== 'undefined';
    this.#o = {
      redirectUri: browser ? `${location.origin}/` : undefined,
      sessionEvents: true,
      refreshSkewSeconds: 30,
      modePollIntervalSeconds: 15,
      followerTimeoutMs: 5000,
      helloTimeoutMs: 300,
      navigate: (url) => globalThis.location.assign(url),
      ...options,
      reconnect: { baseMs: 1000, maxMs: 30000, ...options.reconnect },
    };
    if (!this.#o.redirectUri) throw new TypeError('redirectUri is required outside the browser');
    this.#serverUrl = new URL(options.serverUrl);
    this.#fetch = options.fetch ?? ((...a) => globalThis.fetch(...a));
    this.#storage = options.storage ?? defaultStorage(options.clientId);
    const { coordinator, warning } = chooseCoordinator(options.clientId, options.tabs);
    this.#coordinator = coordinator;
    if (warning) queueMicrotask(() => this.#emitError(warning));
    this.ready = this.#start();
  }

  // ---------------------------------------------------------------------------------------------
  // Public API

  get isAuthenticated() {
    return this.#session !== null;
  }

  /** ID token claims of the current user, or null. */
  get user() {
    return this.#session?.user ?? null;
  }

  get sid() {
    return this.#session?.sid ?? null;
  }

  /** `online` or `offline`: the customer server's mode as last seen. */
  get mode() {
    return this.#mode;
  }

  /** Whether this tab refreshes tokens and holds the WebSocket. Always true outside browsers. */
  get isLeader() {
    return this.#coordinator.isLeader;
  }

  /** `single-tab`, `leader` or `follower`: this tab's part in multi-tab coordination (design D12). */
  get tabRole() {
    if (this.#coordinator.kind === 'single') return 'single-tab';
    return this.#coordinator.isLeader ? 'leader' : 'follower';
  }

  /** Expiry of the current access token (ms since epoch), or null. */
  get expiresAt() {
    return this.#session?.expiresAt ?? null;
  }

  /** Current access token, refreshed first if it is about to expire. */
  async getAccessToken() {
    return this.#ensureToken();
  }

  /**
   * Starts a login. With an `authorize(url)` function (option or argument) the whole flow runs
   * here and resolves with the user. Without one, the browser is sent to the login form and the
   * returned promise never settles; call handleRedirectCallback() on the redirect page.
   * @param {{ authorize?: (url: string) => Promise<string> }} [opts]
   */
  async login(opts = {}) {
    await this.ready;
    if (this.#session) return this.#session.user;
    const authorize = opts.authorize ?? this.#o.authorize;
    const WAIT = Symbol('wait');
    const result = await this.#coordinator.withLoginLock(async () => {
      if (this.#session) return this.#session.user; // another tab finished a login meanwhile
      await this.#clearing;
      // Another tab already sent the browser to the login form: don't start a second one (D12).
      if (!authorize && (await this.#otherTabLoginPending())) return WAIT;
      const keyPair = await generateOfflineKey();
      const ofk = await thumbprint(await publicJwk(keyPair));
      const { verifier, challenge } = await createPkce();
      const state = randomString(16);
      await this.#storage.set(KEYS.PENDING_LOGIN, {
        state,
        verifier,
        keyPair,
        redirectUri: this.#o.redirectUri,
        createdAt: Date.now(),
      });
      const url = new URL(PATHS.AUTHORIZE, this.#serverUrl);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: this.#o.clientId,
        redirect_uri: this.#o.redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ofk,
      }).toString();
      if (authorize) return this.#completeLogin(await authorize(url.toString()));
      try {
        globalThis.sessionStorage?.setItem(this.#pendingMarker, state);
      } catch {}
      this.#o.navigate(url.toString());
      return new Promise(() => {}); // the page navigates away; the lock goes with it
    });
    if (result !== WAIT) return result;
    const user = await this.#waitForOtherTabLogin();
    return user ?? this.login(opts);
  }

  /** True when `url` (default: the current location) carries an authorization response. */
  isRedirectCallback(url = globalThis.location?.href) {
    if (!url) return false;
    const p = new URL(url).searchParams;
    return p.has('state') && (p.has('code') || p.has('error'));
  }

  /**
   * Finishes a login on the redirect page: checks `state`, exchanges the code, stores the session.
   * @param {string} [url]
   */
  async handleRedirectCallback(url = globalThis.location?.href) {
    await this.ready;
    try {
      globalThis.sessionStorage?.removeItem(this.#pendingMarker);
    } catch {}
    // No login lock here: a tab waiting in login() for this redirect may hold it.
    return this.#completeLogin(url);
  }

  /**
   * Sends a request to the customer server with the bearer token. Relative URLs resolve against
   * `serverUrl`. Refreshes once and retries once on `401 invalid_token`.
   * @param {string | URL} input
   * @param {RequestInit} [init]
   * @returns {Promise<Response>}
   */
  fetch(input, init = {}) {
    if (!this.#session) return Promise.reject(new NotAuthenticated());
    const url = new URL(String(input), this.#serverUrl);
    if (url.origin !== this.#serverUrl.origin) {
      return Promise.reject(new TypeError(`refusing to send the access token to ${url.origin}`));
    }
    const controller = new AbortController();
    if (init.signal) {
      if (init.signal.aborted) controller.abort(init.signal.reason);
      else init.signal.addEventListener('abort', () => controller.abort(init.signal.reason), { once: true });
    }
    return new Promise((resolve, reject) => {
      const entry = { reject, controller };
      this.#pending.add(entry);
      this.#authorizedRequest(url, { ...init, signal: controller.signal })
        .then(resolve, reject)
        .finally(() => this.#pending.delete(entry));
    });
  }

  /** Ends the session at the customer server (relayed to the license server) and in every tab. */
  async logout() {
    await this.ready;
    const session = this.#session;
    if (!session) return;
    this.#closeSocket();
    const refreshToken = await this.#storage.get(KEYS.REFRESH_TOKEN);
    try {
      const res = await this.#send(PATHS.LOGOUT, {
        json: refreshToken ? { refresh_token: refreshToken } : {},
        token: session.accessToken,
      });
      if (!res.ok) this.#emitError(new AuthError(res.body.error ?? 'logout_failed', res.body.error_description, { status: res.status }));
    } catch (error) {
      this.#emitError(error);
    }
    this.#end('loggedOut', { sid: session.sid });
  }

  /** Stops timers, the WebSocket and tab coordination. The stored session is kept. */
  close() {
    this.#closed = true;
    this.#stopLeaderDuties();
    this.#coordinator.stop();
  }

  // ---------------------------------------------------------------------------------------------
  // Startup and tabs

  async #start() {
    this.#coordinator.start({
      onLeaderChange: (leader) => this.#onLeaderChange(leader),
      onMessage: (msg) => this.#onTabMessage(msg),
      onVisible: () => this.#onVisible(),
    });
    if (this.#coordinator.kind !== 'single') {
      // Ask the other tabs for a running session (design D12: a new tab starts authenticated).
      const reply = new Promise((resolve) => {
        this.#helloReply = resolve;
        setTimeout(() => resolve(null), this.#o.helloTimeoutMs);
      });
      this.#post({ type: 'hello' });
      const state = await reply;
      this.#helloReply = null;
      if (state?.session) this.#adopt(state.session, state.mode);
    } else {
      await new Promise((r) => queueMicrotask(() => r(undefined)));
    }
    if (!this.#session && this.#coordinator.isLeader) await this.#restoreFromStorage();
  }

  #onLeaderChange(leader) {
    if (this.#closed) return;
    if (!leader) return this.#stopLeaderDuties();
    if (this.#session) this.#startLeaderDuties();
    else if (!this.#helloReply) this.#restoreFromStorage().catch((e) => this.#emitError(e));
  }

  #onVisible() {
    if (!this.#session) {
      this.#post({ type: 'hello' });
      return;
    }
    if (this.#coordinator.isLeader && Date.now() >= this.#session.refreshAt) {
      this.#refresh().catch(() => {});
    }
  }

  /** The leader restores a session from storage after all tabs were closed. */
  #restoreFromStorage() {
    this.#restoring ??= (async () => {
      const refreshToken = await this.#storage.get(KEYS.REFRESH_TOKEN);
      if (!refreshToken || this.#session) return;
      const saved = await this.#storage.get(KEYS.SESSION);
      let res;
      try {
        res = await this.#send(PATHS.TOKEN, { form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: this.#o.clientId } });
      } catch (error) {
        this.#emitError(error);
        return;
      }
      if (this.#session) return; // a login finished meanwhile
      if (res.ok) {
        if (res.body.refresh_token) await this.#storage.set(KEYS.REFRESH_TOKEN, res.body.refresh_token);
        const session = this.#sessionFrom(res.body, saved?.user);
        this.#establish(session, res.body.mode ?? MODES.ONLINE);
      } else if (res.body.error === ERRORS.INVALID_GRANT) {
        // The session ended while no tab was open: nothing to announce, just forget it.
        await this.#clearStorage();
      } else {
        this.#emitError(new AuthError(res.body.error ?? 'restore_failed', res.body.error_description, { status: res.status }));
      }
    })().finally(() => {
      this.#restoring = null;
    });
    return this.#restoring;
  }

  #post(message) {
    this.#coordinator.post({ ...message, from: this.#tabId });
  }

  #onTabMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.from === this.#tabId || this.#closed) return;
    switch (msg.type) {
      case 'hello':
        if (this.#coordinator.isLeader) this.#post({ type: 'state', to: msg.from, session: this.#session, mode: this.#mode });
        break;
      case 'state':
        if (msg.to === this.#tabId) {
          if (this.#helloReply) this.#helloReply(msg);
          else if (msg.session) this.#adopt(msg.session, msg.mode);
        }
        break;
      case 'token':
      case 'authenticated':
        this.#adopt(msg.session, msg.mode);
        break;
      case 'refreshRequest':
        if (this.#coordinator.isLeader) this.#answerRefreshRequest(msg);
        break;
      case 'refreshResult': {
        const waiter = msg.to === this.#tabId && this.#waiters.get(msg.id);
        if (!waiter) break;
        if (msg.session) {
          this.#adopt(msg.session, msg.mode);
          waiter.resolve(msg.session.accessToken);
        } else {
          waiter.reject(errorFromShared(msg.error));
        }
        break;
      }
      case 'forcedLogout':
      case 'loggedOut':
      case 'reauthRequired':
        this.#end(msg.type, { sid: msg.sid, reason: msg.reason }, { fromTab: true });
        break;
      case 'modeChanged':
        this.#setMode(msg.mode, { fromTab: true });
        break;
      default:
    }
  }

  async #answerRefreshRequest(msg) {
    try {
      await this.#refresh(msg.token);
      this.#post({ type: 'refreshResult', to: msg.from, id: msg.id, session: this.#session, mode: this.#mode });
    } catch (error) {
      this.#post({
        type: 'refreshResult',
        to: msg.from,
        id: msg.id,
        error: { code: error.code ?? 'refresh_failed', description: error.description ?? error.message, reason: error.reason },
      });
    }
  }

  /** Takes over a session from another tab (login, restore, refresh). */
  #adopt(shared, mode) {
    if (!shared?.accessToken) return;
    const current = this.#session;
    if (current && current.sid === shared.sid) {
      if (shared.accessToken !== current.accessToken && shared.expiresAt >= current.expiresAt) {
        this.#session = { ...shared };
        this.#resolveWaiters();
        if (mode) this.#setMode(mode, { fromTab: true });
        this.events.emit('tokenRefreshed', { expiresAt: shared.expiresAt });
      } else if (mode) {
        this.#setMode(mode, { fromTab: true });
      }
    } else {
      this.#session = { ...shared };
      this.#resolveWaiters();
      this.events.emit('authenticated', { user: shared.user, sid: shared.sid });
      if (mode) this.#setMode(mode, { fromTab: true });
    }
    if (this.#coordinator.isLeader) this.#startLeaderDuties();
  }

  #resolveWaiters() {
    for (const [id, waiter] of this.#waiters) {
      if (waiter.failedToken !== this.#session.accessToken) {
        this.#waiters.delete(id);
        waiter.resolve(this.#session.accessToken);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Login

  get #pendingMarker() {
    return `auth-client:${this.#o.clientId}:pending`;
  }

  /** True while a redirect login that another tab started is still fresh. */
  async #otherTabLoginPending() {
    if (this.#coordinator.kind === 'single') return false;
    const pending = await this.#storage.get(KEYS.PENDING_LOGIN);
    // Older pending logins were likely abandoned (for example a failed form left open): don't block on them.
    if (!pending || Date.now() - pending.createdAt > PENDING_LOGIN_FRESH_MS) return false;
    let mine = null;
    try {
      mine = globalThis.sessionStorage?.getItem(this.#pendingMarker);
    } catch {}
    return mine !== pending.state;
  }

  /** Waits for the `authenticated` broadcast of the tab that runs the login; null after the window. */
  async #waitForOtherTabLogin() {
    const pending = await this.#storage.get(KEYS.PENDING_LOGIN);
    const remaining = pending ? PENDING_LOGIN_WINDOW_MS - (Date.now() - pending.createdAt) : 0;
    if (this.#session) return this.#session.user;
    if (remaining <= 0) {
      await this.#storage.delete(KEYS.PENDING_LOGIN);
      return null;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(async () => {
        off();
        await this.#storage.delete(KEYS.PENDING_LOGIN);
        resolve(null);
      }, remaining);
      const off = this.events.once('authenticated', ({ user }) => {
        clearTimeout(timer);
        resolve(user);
      });
    });
  }

  async #completeLogin(callbackUrl) {
    const params = new URL(callbackUrl, this.#serverUrl).searchParams;
    const pending = await this.#storage.get(KEYS.PENDING_LOGIN);
    if (!pending || pending.state !== params.get('state')) {
      throw new AuthError(ERRORS.INVALID_REQUEST, 'unknown or reused login state');
    }
    await this.#storage.delete(KEYS.PENDING_LOGIN);
    if (params.get('error')) throw new AuthError(params.get('error'), params.get('error_description') ?? undefined);
    const code = params.get('code');
    if (!code) throw new AuthError(ERRORS.INVALID_REQUEST, 'the redirect carries no code');
    const res = await this.#send(PATHS.TOKEN, {
      form: {
        grant_type: 'authorization_code',
        code,
        code_verifier: pending.verifier,
        redirect_uri: pending.redirectUri,
        client_id: this.#o.clientId,
      },
    });
    if (!res.ok) throw new AuthError(res.body.error ?? 'login_failed', res.body.error_description, { status: res.status });
    await this.#clearing;
    await this.#storage.set(KEYS.OFFLINE_KEY, pending.keyPair);
    if (res.body.refresh_token) await this.#storage.set(KEYS.REFRESH_TOKEN, res.body.refresh_token);
    else await this.#storage.delete(KEYS.REFRESH_TOKEN);
    const session = this.#sessionFrom(res.body);
    await this.#storage.set(KEYS.SESSION, { sid: session.sid, user: session.user });
    this.#establish(session, res.body.mode ?? MODES.ONLINE);
    return session.user;
  }

  /** Sets a new session in this tab, announces it to all tabs, and starts the leader duties. */
  #establish(session, mode) {
    this.#session = session;
    this.#resolveWaiters();
    this.#post({ type: 'authenticated', session, mode });
    this.events.emit('authenticated', { user: session.user, sid: session.sid });
    this.#setMode(mode);
    if (this.#coordinator.isLeader) this.#startLeaderDuties();
  }

  #sessionFrom(body, previousUser) {
    const at = decodeJwt(body.access_token) ?? {};
    const id = body.id_token ? decodeJwt(body.id_token) : null;
    const now = Date.now();
    const lifetimeMs = Math.max(1, Number(body.expires_in) || (at.exp && at.iat ? at.exp - at.iat : 300)) * 1000;
    const skewMs = Math.min(this.#o.refreshSkewSeconds * 1000, lifetimeMs / 2);
    const expiresAt = now + lifetimeMs;
    return {
      sid: at.sid ?? id?.sid,
      user: id ? { ...id } : (previousUser ?? this.#session?.user ?? { sub: at.sub }),
      accessToken: body.access_token,
      expiresAt,
      refreshAt: expiresAt - skewMs,
      offlineLogin: at.offline_login === true,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Requests and refresh

  async #authorizedRequest(url, init) {
    const send = (token) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      return this.#fetch(url, { ...init, headers });
    };
    let token = await this.#ensureToken();
    let res = await send(token);
    if (res.status !== 401) return res;
    let problem = await bearerProblem(res);
    if (problem.error === ERRORS.INVALID_TOKEN) {
      token = await this.#refresh(token);
      res = await send(token);
      if (res.status !== 401) return res;
      problem = await bearerProblem(res);
    }
    if (problem.error === ERRORS.SESSION_REVOKED) {
      const reason = problem.reason ?? REVOCATION_REASONS.REVOKED;
      this.#end('forcedLogout', { sid: this.#session?.sid, reason });
      throw new SessionRevoked(reason);
    }
    return res;
  }

  async #ensureToken() {
    const session = this.#session;
    if (!session) throw new NotAuthenticated();
    if (Date.now() < session.refreshAt) return session.accessToken;
    return this.#refresh(session.accessToken);
  }

  /** One refresh at a time per tab; followers ask the leader. */
  #refresh(failedToken) {
    const session = this.#session;
    if (!session) return Promise.reject(new NotAuthenticated());
    if (failedToken && failedToken !== session.accessToken && Date.now() < session.refreshAt) {
      return Promise.resolve(session.accessToken);
    }
    this.#refreshing ??= (this.#coordinator.isLeader ? this.#leaderRefresh() : this.#askLeader(failedToken ?? session.accessToken)).finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  #askLeader(failedToken) {
    return new Promise((resolve, reject) => {
      const id = randomString(9);
      const timer = setTimeout(async () => {
        // The leader didn't answer (frozen background tab): take over and refresh here.
        this.#waiters.delete(id);
        try {
          await this.#coordinator.takeOver();
          resolve(await this.#leaderRefresh());
        } catch (error) {
          reject(error);
        }
      }, this.#o.followerTimeoutMs);
      this.#waiters.set(id, {
        failedToken,
        resolve: (token) => {
          clearTimeout(timer);
          this.#waiters.delete(id);
          resolve(token);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.#waiters.delete(id);
          reject(error);
        },
      });
      this.#post({ type: 'refreshRequest', id, token: failedToken });
    });
  }

  /** Central refresh, or offline continuation when the customer server is offline (design D11.2). */
  async #leaderRefresh() {
    const session = this.#session;
    if (!session) throw new NotAuthenticated();
    const refreshToken = await this.#storage.get(KEYS.REFRESH_TOKEN);
    try {
      if (refreshToken && this.#mode === MODES.ONLINE) {
        const outcome = await this.#centralRefresh(session, refreshToken);
        if (outcome !== 'offline') return outcome;
      }
      const outcome = await this.#offlineRenew(session);
      if (outcome !== 'online') return outcome;
      if (!refreshToken) {
        this.#end('reauthRequired', { sid: session.sid, reason: ERRORS.REAUTH_REQUIRED });
        throw new SessionRevoked(ERRORS.REAUTH_REQUIRED);
      }
      const again = await this.#centralRefresh(session, refreshToken);
      if (again === 'offline') throw new AuthError(ERRORS.CENTRAL_UNAVAILABLE, 'the customer server switched modes twice');
      return again;
    } catch (error) {
      if (!(error instanceof SessionRevoked) && this.#session === session) {
        this.#emitError(error);
        this.#scheduleRefresh(RETRY_AFTER_FAILURE_MS);
      }
      throw error;
    }
  }

  /** @returns {Promise<string | 'offline'>} the new access token, or 'offline' */
  async #centralRefresh(session, refreshToken) {
    const res = await this.#send(PATHS.TOKEN, {
      form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: this.#o.clientId },
    });
    if (this.#session !== session) throw new SessionRevoked();
    if (res.ok) {
      if (res.body.refresh_token) await this.#storage.set(KEYS.REFRESH_TOKEN, res.body.refresh_token);
      return this.#applyTokens(res.body, MODES.ONLINE);
    }
    if (res.body.error === ERRORS.CENTRAL_UNAVAILABLE) {
      this.#setMode(MODES.OFFLINE);
      return 'offline';
    }
    if (res.body.error === ERRORS.INVALID_GRANT) {
      // Refresh token revoked, rotated away or expired: same as a forced logout (design D7 fallbacks).
      this.#end('forcedLogout', { sid: session.sid, reason: REVOCATION_REASONS.REVOKED });
      throw new SessionRevoked(REVOCATION_REASONS.REVOKED);
    }
    throw new AuthError(res.body.error ?? 'refresh_failed', res.body.error_description, { status: res.status });
  }

  /** @returns {Promise<string | 'online'>} the new access token, or 'online' (refresh centrally) */
  async #offlineRenew(session) {
    const keyPair = await this.#storage.get(KEYS.OFFLINE_KEY);
    if (!keyPair) {
      this.#end('reauthRequired', { sid: session.sid, reason: 'offline_key_missing' });
      throw new SessionRevoked(ERRORS.REAUTH_REQUIRED);
    }
    const htu = new URL(PATHS.OFFLINE_TOKEN, this.#serverUrl).toString();
    const proof = await signProof(keyPair, htu);
    const res = await this.#send(PATHS.OFFLINE_TOKEN, { json: { access_token: session.accessToken, proof } });
    if (this.#session !== session) throw new SessionRevoked();
    if (res.ok) return this.#applyTokens(res.body, res.body.mode ?? MODES.OFFLINE);
    const { error, error_description: description } = res.body;
    if (error === ERRORS.CENTRAL_AVAILABLE) {
      this.#setMode(MODES.ONLINE);
      return 'online';
    }
    if (error === ERRORS.REAUTH_REQUIRED || error === ERRORS.INVALID_TOKEN) {
      this.#end('reauthRequired', { sid: session.sid, reason: description ?? error });
      throw new SessionRevoked(ERRORS.REAUTH_REQUIRED);
    }
    if (error === ERRORS.SESSION_REVOKED) {
      const reason = description ?? REVOCATION_REASONS.REVOKED;
      this.#end('forcedLogout', { sid: session.sid, reason });
      throw new SessionRevoked(reason);
    }
    // license_unavailable and others: the session stays, requests fail until the lease is back.
    throw new AuthError(error ?? 'offline_renewal_failed', description, { status: res.status });
  }

  #applyTokens(body, mode) {
    const session = this.#sessionFrom(body);
    this.#session = { ...session, user: this.#session?.user ?? session.user };
    this.#setMode(mode);
    this.#post({ type: 'token', session: this.#session, mode: this.#mode });
    this.events.emit('tokenRefreshed', { expiresAt: this.#session.expiresAt });
    this.#resolveWaiters();
    if (this.#coordinator.isLeader) this.#startLeaderDuties();
    return this.#session.accessToken;
  }

  // ---------------------------------------------------------------------------------------------
  // Mode

  #setMode(mode, { fromTab = false } = {}) {
    if (mode !== MODES.ONLINE && mode !== MODES.OFFLINE) return;
    if (mode === this.#mode) return;
    this.#mode = mode;
    if (!fromTab) this.#post({ type: 'modeChanged', mode });
    this.events.emit('modeChanged', { mode });
    if (this.#coordinator.isLeader) this.#updatePolling();
  }

  /** A mode notice from the customer server (WebSocket or /auth/status). */
  async #onServerMode(mode) {
    if (mode === this.#mode) return;
    this.#setMode(mode);
    if (mode === MODES.ONLINE && this.#session && this.#coordinator.isLeader && (await this.#storage.get(KEYS.REFRESH_TOKEN))) {
      this.#refresh().catch(() => {});
    }
  }

  #updatePolling() {
    const shouldPoll = this.#coordinator.isLeader && this.#session && this.#mode === MODES.OFFLINE && !this.#closed;
    if (shouldPoll && !this.#timers.poll) {
      this.#timers.poll = setInterval(() => this.#pollStatus(), this.#o.modePollIntervalSeconds * 1000);
      this.#timers.poll.unref?.();
    } else if (!shouldPoll && this.#timers.poll) {
      clearInterval(this.#timers.poll);
      this.#timers.poll = null;
    }
  }

  async #pollStatus() {
    try {
      const res = await this.#fetch(new URL(PATHS.STATUS, this.#serverUrl), { headers: { accept: 'application/json' } });
      if (!res.ok) return;
      const { mode } = await res.json();
      await this.#onServerMode(mode);
    } catch {}
  }

  // ---------------------------------------------------------------------------------------------
  // Leader duties: refresh timer, WebSocket, mode polling

  #startLeaderDuties() {
    if (!this.#session || this.#closed) return;
    this.#scheduleRefresh();
    this.#connectSocket();
    this.#updatePolling();
  }

  #stopLeaderDuties() {
    clearTimeout(this.#timers.refresh);
    clearTimeout(this.#timers.reconnect);
    clearInterval(this.#timers.poll);
    this.#timers = { refresh: null, reconnect: null, poll: null };
    this.#closeSocket();
  }

  #scheduleRefresh(delay) {
    clearTimeout(this.#timers.refresh);
    if (!this.#session || !this.#coordinator.isLeader || this.#closed) return;
    const ms = delay ?? Math.max(0, this.#session.refreshAt - Date.now());
    this.#timers.refresh = setTimeout(() => {
      this.#timers.refresh = null;
      this.#refresh().catch(() => {});
    }, ms);
    this.#timers.refresh.unref?.();
  }

  #connectSocket() {
    const WS = this.#o.WebSocket ?? globalThis.WebSocket;
    if (!this.#o.sessionEvents || !WS || this.#ws || this.#timers.reconnect) return;
    if (!this.#session || !this.#coordinator.isLeader || this.#closed) return;
    const url = new URL(PATHS.EVENTS, this.#serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.events.emit('connection', { state: 'connecting' });
    const ws = new WS(url.toString());
    this.#ws = ws;
    const session = this.#session;

    ws.addEventListener('open', async () => {
      if (this.#ws !== ws) return;
      this.events.emit('connection', { state: 'open' });
      try {
        const token = this.#wsRefreshFirst ? await this.#refresh(session.accessToken) : await this.#ensureToken();
        this.#wsRefreshFirst = false;
        if (this.#ws === ws) ws.send(JSON.stringify({ type: WS_MESSAGES.AUTH, access_token: token }));
      } catch {
        if (this.#ws === ws) ws.close(1000);
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      switch (msg?.type) {
        case WS_MESSAGES.SUBSCRIBED:
          this.#wsAttempts = 0;
          if (msg.mode) this.#onServerMode(msg.mode);
          break;
        case WS_MESSAGES.SESSION_REVOKED:
          this.#end('forcedLogout', { sid: msg.sid, reason: msg.reason ?? REVOCATION_REASONS.REVOKED });
          break;
        case WS_MESSAGES.MODE:
          this.#onServerMode(msg.mode);
          break;
        case WS_MESSAGES.REAUTH_REQUIRED:
          this.#end('reauthRequired', { sid: msg.sid, reason: ERRORS.REAUTH_REQUIRED });
          break;
        default:
      }
    });

    ws.addEventListener('close', (event) => {
      if (this.#ws === ws) this.#ws = null;
      if (ws.manualClose) {
        this.events.emit('connection', { state: 'closed', code: event.code });
        return;
      }
      this.events.emit('connection', { state: 'closed', code: event.code });
      if (event.code === CLOSE_CODES.REVOKED) {
        // The server ended the session; the message normally arrived first. Never reconnect.
        if (this.#session === session) this.#end('forcedLogout', { sid: session.sid, reason: REVOCATION_REASONS.REVOKED });
        return;
      }
      if (event.code === CLOSE_CODES.UNAUTHORIZED) this.#wsRefreshFirst = true;
      if (!this.#session || !this.#coordinator.isLeader || this.#closed) return;
      const { baseMs, maxMs } = this.#o.reconnect;
      const backoff = Math.min(maxMs, baseMs * 2 ** this.#wsAttempts);
      this.#wsAttempts += 1;
      const delay = Math.round(backoff / 2 + Math.random() * (backoff / 2));
      this.#timers.reconnect = setTimeout(() => {
        this.#timers.reconnect = null;
        this.#connectSocket();
      }, delay);
      this.#timers.reconnect.unref?.();
    });
    ws.addEventListener('error', () => {});
  }

  #closeSocket() {
    clearTimeout(this.#timers.reconnect);
    this.#timers.reconnect = null;
    const ws = this.#ws;
    if (!ws) return;
    ws.manualClose = true;
    this.#ws = null;
    try {
      ws.close(1000, 'client closed');
    } catch {}
  }

  // ---------------------------------------------------------------------------------------------
  // Ending a session (forced logout, logout, re-authentication)

  /**
   * Clears the session in this tab and emits the event exactly once per session. The tab where the
   * end was detected also clears the shared storage and tells the other tabs.
   * @param {'forcedLogout' | 'loggedOut' | 'reauthRequired'} kind
   * @param {{ sid?: string, reason?: string }} detail
   * @param {{ fromTab?: boolean }} [opts]
   */
  #end(kind, detail, opts = {}) {
    const { sid, reason } = detail;
    const { fromTab = false } = opts;
    const session = this.#session;
    if (!session) return false;
    if (sid && sid !== session.sid) return false; // stale signal for an older session
    // A revocation with reason `logout` is this session's own logout (perhaps from another tab).
    if (kind === 'forcedLogout' && reason === REVOCATION_REASONS.LOGOUT) kind = 'loggedOut';
    this.#session = null;
    this.#refreshing = null;
    this.#wsAttempts = 0;
    this.#stopLeaderDuties();
    const error = new SessionRevoked(reason ?? kind);
    for (const entry of this.#pending) {
      entry.reject(error);
      entry.controller.abort(error);
    }
    this.#pending.clear();
    for (const waiter of this.#waiters.values()) waiter.reject(error);
    this.#waiters.clear();
    if (!fromTab) {
      this.#clearing = this.#clearStorage();
      this.#post({ type: kind, sid: session.sid, reason });
    }
    const payload = kind === 'forcedLogout' ? { reason, sid: session.sid } : kind === 'reauthRequired' ? { reason, sid: session.sid } : { sid: session.sid };
    this.events.emit(kind, payload);
    return true;
  }

  async #clearStorage() {
    try {
      await Promise.all([this.#storage.delete(KEYS.REFRESH_TOKEN), this.#storage.delete(KEYS.OFFLINE_KEY), this.#storage.delete(KEYS.SESSION)]);
    } catch (error) {
      this.#emitError(error);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP

  /** POSTs a form or JSON to a customer-server endpoint. Network failures throw `network_error`. */
  /**
   * @param {string} path
   * @param {{ form?: Record<string, string>, json?: object, token?: string }} payload
   */
  async #send(path, payload) {
    const { form, json, token } = payload;
    const headers = { accept: 'application/json' };
    let body;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json ?? {});
    }
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await this.#fetch(new URL(path, this.#serverUrl), { method: 'POST', headers, body });
    } catch (cause) {
      throw new AuthError('network_error', `customer server unreachable: ${cause?.message ?? cause}`, { cause });
    }
    let parsed = {};
    try {
      parsed = await res.json();
    } catch {}
    return { ok: res.ok, status: res.status, body: parsed ?? {} };
  }

  #emitError(error) {
    this.events.emit('error', { error });
  }
}

/** Reads the bearer error from a 401: the WWW-Authenticate header first, then the JSON body. */
async function bearerProblem(res) {
  const header = res.headers.get('www-authenticate') ?? '';
  const fromHeader = /error="([^"]+)"/.exec(header)?.[1];
  let body = {};
  try {
    body = await res.clone().json();
  } catch {}
  return { error: body?.error ?? fromHeader ?? ERRORS.INVALID_TOKEN, reason: body?.reason };
}

function errorFromShared(error) {
  if (error?.code === 'session_revoked') return new SessionRevoked(error.reason ?? error.description);
  if (error?.code === 'not_authenticated') return new NotAuthenticated();
  return new AuthError(error?.code ?? 'refresh_failed', error?.description);
}
