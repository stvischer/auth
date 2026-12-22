// A small stand-in for @stvischer/license-server, speaking the protocol in docs/protocol.md.
// It keeps this package's tests independent of the sibling package (design D1); the
// contract and E2E tests at the repo root run against the real license server.
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { BACKCHANNEL_LOGOUT_EVENT, PASSWORD_RELAY_GRANT, TOKEN_TYPES } from '../src/protocol.js';

export async function createKey() {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = await calculateJwkThumbprint(jwk);
  jwk.alg = 'ES256';
  jwk.use = 'sig';
  return { privateKey, jwk };
}

/**
 * @param {{ clientId?: string, clientSecret?: string, audience?: string, accessTtl?: number, offlineLogin?: boolean }} [opts]
 */
export async function startFakeLicenseServer(opts = {}) {
  const clientId = opts.clientId ?? 'customer-a';
  const clientSecret = opts.clientSecret ?? 'secret-a';
  const audience = opts.audience ?? 'http://customer-a.localhost';
  const accessTtl = opts.accessTtl ?? 300;
  let keys = [await createKey()];
  const accounts = new Map(); // email -> account
  const sessions = new Map(); // sid -> { sub, active, refresh, serverId }
  const refreshTokens = new Map(); // token -> sid
  const calls = [];
  const journal = [];
  let syncVersion = 1;
  let down = false;
  let leaseStatus = 'active';
  let leaseGrace = 600;
  let leaseIat = null;
  let revokeOfflineAnswer = [];
  let backchannelUrl = null;
  // The customer's central offline login switch: lease claim, relay field and account sync.
  let offlineLogin = opts.offlineLogin ?? true;
  let leaseClaim = true;

  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const issuer = `http://localhost:${port}`;

  const sign = (payload, typ, ttl, aud, extra = {}) =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: 'ES256', typ, kid: keys[0].jwk.kid })
      .setIssuer(issuer)
      .setAudience(aud)
      .setIssuedAt(extra.iat)
      .setJti(randomUUID())
      .setExpirationTime((extra.iat ?? Math.floor(Date.now() / 1000)) + ttl)
      .sign(keys[0].privateKey);

  const api = {
    issuer,
    port,
    calls,
    journal,
    accounts,
    sessions,
    addAccount(email, password, { name = email, customer = clientId } = {}) {
      const a = { sub: randomUUID(), email, password, name, customer, credentialsVersion: 1, disabled: false, version: ++syncVersion };
      accounts.set(email, a);
      return a;
    },
    changePassword(email, password) {
      const a = accounts.get(email);
      a.password = password;
      a.credentialsVersion += 1;
      a.version = ++syncVersion;
    },
    disable(email) {
      const a = accounts.get(email);
      a.disabled = true;
      a.version = ++syncVersion;
    },
    setDown(value) {
      down = value;
    },
    setLease({ status, grace, iat } = {}) {
      if (status) leaseStatus = status;
      if (grace) leaseGrace = grace;
      if (iat !== undefined) leaseIat = iat;
    },
    /** Sets the central switch. `leaseClaim: false` leaves the claim out of the lease, like an older license server. */
    setOfflineLogin(value, { leaseClaim: withClaim = true } = {}) {
      offlineLogin = value;
      leaseClaim = withClaim;
    },
    setRevokeOffline(sids) {
      revokeOfflineAnswer = sids;
    },
    setBackchannel(url) {
      backchannelUrl = url;
    },
    async rotateKey() {
      keys = [await createKey(), ...keys];
    },
    /** Signs an access token directly, for verification tests. */
    accessToken(claims = {}, { ttl = accessTtl, aud = audience, iat } = {}) {
      return sign({ sid: randomBytes(8).toString('hex'), sub: randomUUID(), scope: 'api', client_id: clientId, ...claims }, TOKEN_TYPES.ACCESS, ttl, aud, {
        iat,
      });
    },
    logoutToken({ sid, sub, reason = 'superseded' }, { aud = clientId } = {}) {
      return sign({ sid, sub, reason, events: { [BACKCHANNEL_LOGOUT_EVENT]: {} } }, TOKEN_TYPES.LOGOUT, 120, aud);
    },
    async sendBackchannel(url, payload) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: await api.logoutToken(payload) }).toString(),
      });
      return res.status;
    },
    async revoke(sid, reason = 'superseded') {
      const s = sessions.get(sid);
      if (s) s.active = false;
      if (backchannelUrl) await api.sendBackchannel(backchannelUrl, { sid, sub: s?.sub, reason });
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };

  async function issue(account, serverId, ofk, sid) {
    const authTime = Math.floor(Date.now() / 1000);
    const session = sessions.get(sid) ?? { sub: account.sub, active: true, serverId, authTime, ofk };
    sessions.set(sid, session);
    const refresh = randomBytes(16).toString('hex');
    refreshTokens.set(refresh, sid);
    return {
      access_token: await sign(
        {
          sub: account.sub,
          sid,
          scope: 'api',
          client_id: clientId,
          customer_id: account.customer,
          license_id: `${account.customer}-license`,
          srv: serverId,
          auth_time: session.authTime,
          ...(session.ofk && { ofk: session.ofk }),
        },
        TOKEN_TYPES.ACCESS,
        accessTtl,
        audience,
      ),
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: refresh,
      id_token: await sign({ sub: account.sub, sid, email: account.email, name: account.name, auth_time: session.authTime }, 'JWT', 300, clientId),
      credentials_version: account.credentialsVersion,
      offline_login: offlineLogin,
    };
  }

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  server.on('request', async (req, res) => {
    if (down) return req.socket.destroy();
    const url = new URL(req.url, issuer);
    let body = '';
    for await (const c of req) body += c;
    calls.push({ method: req.method, path: url.pathname, serverId: req.headers['x-server-id'], body });
    const authOk = req.headers.authorization === `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    const serverId = req.headers['x-server-id'];

    if (url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, { issuer, jwks_uri: `${issuer}/jwks`, token_endpoint: `${issuer}/token`, backchannel_logout_supported: true });
    }
    if (url.pathname === '/jwks') return json(res, 200, { keys: keys.map((k) => k.jwk) });
    if (!authOk) return json(res, 401, { error: 'invalid_client' });
    if (!serverId) return json(res, 400, { error: 'invalid_request' });

    if (url.pathname === '/token') {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === PASSWORD_RELAY_GRANT) {
        const a = accounts.get(p.get('username'));
        if (!a || a.password !== p.get('password') || a.disabled || a.customer !== clientId)
          return json(res, 400, { error: 'invalid_grant', error_description: 'invalid username or password' });
        if (leaseStatus !== 'active') return json(res, 400, { error: 'license_invalid', error_description: 'The license is not valid (license suspended).' });
        for (const [sid, s] of sessions) if (s.sub === a.sub && s.active) await api.revoke(sid, 'superseded');
        return json(res, 200, await issue(a, serverId, p.get('ofk') ?? undefined, randomBytes(12).toString('base64url')));
      }
      if (p.get('grant_type') === 'refresh_token') {
        const sid = refreshTokens.get(p.get('refresh_token'));
        refreshTokens.delete(p.get('refresh_token'));
        const s = sid && sessions.get(sid);
        if (!s?.active) return json(res, 400, { error: 'invalid_grant', error_description: 'refresh token invalid' });
        const a = [...accounts.values()].find((x) => x.sub === s.sub);
        return json(res, 200, await issue(a, serverId, s.ofk, sid));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/sync/lease') {
      const iat = leaseIat ?? Math.floor(Date.now() / 1000);
      const lease = await sign(
        {
          customer_id: clientId,
          license_id: `${clientId}-license`,
          srv: serverId,
          status: leaseStatus,
          max_sessions: 1,
          accounts_version: syncVersion,
          ...(leaseClaim && { offline_login: offlineLogin }),
        },
        TOKEN_TYPES.LEASE,
        leaseGrace,
        clientId,
        { iat },
      );
      return json(res, 200, { lease, status: leaseStatus, expires_in: leaseGrace });
    }
    if (url.pathname === '/sync/accounts') {
      if (!offlineLogin) return json(res, 403, { error: 'offline_login_disabled', error_description: 'offline login is not enabled for this customer' });
      const since = Number(url.searchParams.get('since') ?? 0);
      const changed = [...accounts.values()].filter((a) => a.version > since && a.customer === clientId);
      return json(res, 200, {
        version: syncVersion,
        accounts: changed.map((a) => ({ sub: a.sub, email: a.email, name: a.name, disabled: a.disabled, credentials_version: a.credentialsVersion })),
      });
    }
    if (url.pathname === '/sync/offline-events') {
      const payload = JSON.parse(body);
      journal.push(payload);
      return json(res, 200, { accepted: payload.events.length, revokeOffline: revokeOfflineAnswer });
    }
    if (url.pathname === '/session/logout') {
      const payload = JSON.parse(body);
      const sid = payload.sid ?? refreshTokens.get(payload.refresh_token);
      if (sid && sessions.get(sid)?.active) {
        sessions.get(sid).active = false;
        return json(res, 200, { revoked: true });
      }
      return json(res, 200, { revoked: false });
    }
    json(res, 404, { error: 'not_found' });
  });

  return api;
}
