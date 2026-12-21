// In-process fake of the customer server endpoints the client uses (docs/protocol.md section 8):
// an injectable fetch and WebSocket class. Tokens are unsigned JWT-shaped strings; the client
// never verifies them, it only reads `sid`, `exp` and the ID token claims.

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 3000, interval = 5 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export function createFakeServer({ base = 'http://customer.test', accessTtl = 300 } = {}) {
  let counter = 0;
  const fake = {
    base,
    mode: 'online',
    accessTtl,
    calls: [],
    codes: new Map(),
    refreshTokens: new Map(), // token → sid
    revoked: new Map(), // sid → reason
    offlineLogins: new Set(),
    sockets: [],
    /** Scripted response for the next /auth/offline/token call. */
    nextOffline: null,
    /** Scripted response for the next /auth/token refresh. */
    nextRefresh: null,
    /** Delay (ms) of every /auth/token refresh. */
    refreshDelay: 0,
    ofk: new Map(), // sid → thumbprint

    count(path, filter = () => true) {
      return fake.calls.filter((c) => c.path === path && filter(c)).length;
    },

    accessToken(sid, { ttl = fake.accessTtl, offlineLogin = false } = {}) {
      const iat = Math.floor(Date.now() / 1000);
      return `${b64({ alg: 'none', typ: 'at+jwt' })}.${b64({ sub: 'user-1', sid, iat, exp: iat + ttl, ...(offlineLogin && { offline_login: true }), n: ++counter })}.sig`;
    },

    tokenResponse(sid, { refresh = true, offlineLogin = false } = {}) {
      const body = {
        access_token: fake.accessToken(sid, { offlineLogin }),
        token_type: 'Bearer',
        expires_in: fake.accessTtl,
        id_token: `${b64({ alg: 'none' })}.${b64({ sub: 'user-1', sid, email: 'alice@a.test', name: 'Alice' })}.sig`,
        mode: fake.mode,
      };
      if (refresh) {
        body.refresh_token = `rt-${++counter}`;
        fake.refreshTokens.set(body.refresh_token, sid);
      }
      return body;
    },

    /** Acts as the login form: returns the redirect URL the browser would land on. */
    authorize(url, { error } = {}) {
      const u = new URL(url);
      const p = u.searchParams;
      const redirect = new URL(p.get('redirect_uri'));
      redirect.searchParams.set('state', p.get('state'));
      if (error) {
        redirect.searchParams.set('error', error);
        redirect.searchParams.set('error_description', `${error} (fake)`);
        return redirect.toString();
      }
      const code = `code-${++counter}`;
      const sid = fake.mode === 'offline' ? `off_${counter}` : `sid-${counter}`;
      fake.codes.set(code, { challenge: p.get('code_challenge'), ofk: p.get('ofk'), sid, redirectUri: p.get('redirect_uri') });
      fake.ofk.set(sid, p.get('ofk'));
      redirect.searchParams.set('code', code);
      return redirect.toString();
    },

    sid(token) {
      return unb64(token.split('.')[1]).sid;
    },

    claims(token) {
      return unb64(token.split('.')[1]);
    },

    checkBearer(header) {
      const token = /^Bearer (.+)$/.exec(header ?? '')?.[1];
      if (!token) return { status: 401, error: 'invalid_token' };
      const claims = fake.claims(token);
      if (fake.revoked.has(claims.sid)) return { status: 401, error: 'session_revoked', reason: fake.revoked.get(claims.sid) };
      if (claims.exp * 1000 <= Date.now()) return { status: 401, error: 'invalid_token' };
      return { status: 200, claims };
    },

    /** Server side revocation: denylist plus `session.revoked` over the sockets of that sid. */
    revoke(sid, reason = 'superseded', { notify = true } = {}) {
      fake.revoked.set(sid, reason);
      if (!notify) return;
      for (const ws of fake.sockets) {
        if (ws.sid === sid && ws.readyState === 1) {
          ws.serverSend({ type: 'session.revoked', sid, reason });
          ws.serverClose(4001);
        }
      }
    },

    setMode(mode, { notify = true } = {}) {
      fake.mode = mode;
      if (notify) for (const ws of fake.sockets) if (ws.sid && ws.readyState === 1) ws.serverSend({ type: 'mode', mode });
    },

    openSockets() {
      return fake.sockets.filter((ws) => ws.readyState === 1);
    },

    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const headers = new Headers(init.headers);
      const text = typeof init.body === 'string' ? init.body : '';
      const body = (headers.get('content-type') ?? '').includes('json') ? JSON.parse(text || '{}') : Object.fromEntries(new URLSearchParams(text));
      const call = { method, path: url.pathname, body, authorization: headers.get('authorization') };
      fake.calls.push(call);
      if (init.signal?.aborted) throw init.signal.reason ?? new Error('aborted');

      if (method === 'POST' && url.pathname === '/auth/token') {
        if (body.grant_type === 'authorization_code') {
          const entry = fake.codes.get(body.code);
          fake.codes.delete(body.code);
          if (!entry) return json(400, { error: 'invalid_grant' });
          const { createHash } = await import('node:crypto');
          if (createHash('sha256').update(body.code_verifier).digest('base64url') !== entry.challenge) return json(400, { error: 'invalid_grant' });
          if (body.redirect_uri !== entry.redirectUri) return json(400, { error: 'invalid_grant' });
          const offline = entry.sid.startsWith('off_');
          if (offline) fake.offlineLogins.add(entry.sid);
          return json(200, fake.tokenResponse(entry.sid, { refresh: !offline, offlineLogin: offline }));
        }
        if (body.grant_type === 'refresh_token') {
          if (fake.refreshDelay) await sleep(fake.refreshDelay);
          if (fake.nextRefresh) {
            const r = fake.nextRefresh;
            fake.nextRefresh = null;
            return json(r.status, r.body);
          }
          if (fake.mode === 'offline') return json(503, { error: 'central_unavailable' });
          const sid = fake.refreshTokens.get(body.refresh_token);
          fake.refreshTokens.delete(body.refresh_token);
          if (!sid || fake.revoked.has(sid)) return json(400, { error: 'invalid_grant' });
          return json(200, { ...fake.tokenResponse(sid), mode: 'online' });
        }
      }
      if (method === 'POST' && url.pathname === '/auth/offline/token') {
        if (fake.nextOffline) {
          const r = fake.nextOffline;
          fake.nextOffline = null;
          return json(r.status, r.body);
        }
        const claims = fake.claims(body.access_token);
        const [h, p] = body.proof.split('.').slice(0, 2).map(unb64);
        if (h.typ !== 'offline-proof+jwt' || !h.jwk || p.htu !== `${fake.base}/auth/offline/token`)
          return json(401, { error: 'invalid_token', error_description: 'bad proof' });
        const { calculateThumbprint } = await import('./thumbprint.js');
        if ((await calculateThumbprint(h.jwk)) !== fake.ofk.get(claims.sid)) return json(401, { error: 'invalid_token', error_description: 'ofk mismatch' });
        if (fake.mode === 'online' && !claims.offline_login) return json(409, { error: 'central_available' });
        if (fake.revoked.has(claims.sid)) return json(401, { error: 'session_revoked', error_description: fake.revoked.get(claims.sid) });
        return json(200, {
          access_token: fake.accessToken(claims.sid, { offlineLogin: claims.offline_login }),
          token_type: 'Bearer',
          expires_in: fake.accessTtl,
          mode: fake.mode,
        });
      }
      if (method === 'POST' && url.pathname === '/auth/logout') {
        const check = fake.checkBearer(headers.get('authorization'));
        const sid = check.claims?.sid ?? (call.authorization && fake.sid(call.authorization.slice(7)));
        if (sid) fake.revoke(sid, 'logout');
        return json(200, { ok: true, relayed: true });
      }
      if (method === 'GET' && url.pathname === '/auth/status') return json(200, { mode: fake.mode });
      if (url.pathname.startsWith('/api/')) {
        const check = fake.checkBearer(headers.get('authorization'));
        if (check.status !== 200) {
          return json(401, { error: check.error, ...(check.reason && { reason: check.reason }) }, { 'www-authenticate': `Bearer error="${check.error}"` });
        }
        return json(200, { sid: check.claims.sid, body: init.body ?? null });
      }
      return json(404, { error: 'not_found' });
    },
  };

  /** EventTarget-style WebSocket like the browser's and Node's global one. */
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    sid = null;
    constructor(url) {
      super();
      this.url = url;
      fake.sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (fake.refuseSockets) return this.#closed(1006);
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }, 1);
    }
    send(data) {
      const msg = JSON.parse(data);
      this.sent.push(msg);
      if (msg.type !== 'auth' || this.sid) return;
      const check = fake.checkBearer(`Bearer ${msg.access_token}`);
      setTimeout(() => {
        if (check.status === 401 && check.error === 'session_revoked') {
          const sid = fake.sid(msg.access_token);
          this.serverSend({ type: 'session.revoked', sid, reason: check.reason });
          return this.serverClose(4001);
        }
        if (check.status !== 200) return this.serverClose(4401);
        this.sid = check.claims.sid;
        this.serverSend({ type: 'subscribed', sid: this.sid, mode: fake.mode });
      }, 1);
    }
    close(code = 1000) {
      this.#closed(code);
    }
    serverSend(message) {
      if (this.readyState !== 1) return;
      const event = new Event('message');
      event.data = JSON.stringify(message);
      this.dispatchEvent(event);
    }
    serverClose(code) {
      this.#closed(code);
    }
    #closed(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const event = new Event('close');
      event.code = code;
      setTimeout(() => this.dispatchEvent(event), 1);
    }
  }
  fake.WebSocket = FakeWebSocket;
  fake.fetchFn = (...a) => fake.fetch(...a);
  return fake;
}
