// Everything that talks to the license server: discovery, JWKS (cached on disk, rate-limited
// refetch for unknown kids), and the calls a customer server makes. Every call carries the
// client credentials and X-Server-Id (design D13).
import { createLocalJWKSet } from 'jose';
import { LICENSE_SERVER_PATHS, PASSWORD_RELAY_GRANT, SERVER_ID_HEADER, SERVER_TIME_HEADER } from './protocol.js';

/** A network-level failure (refused, timeout, 5xx): the license server is not reachable. */
export class CentralUnavailableError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'CentralUnavailableError';
  }
}

/** The license server answered with an OAuth error. */
export class CentralError extends Error {
  constructor(status, body) {
    super(body?.error_description ?? body?.error ?? `HTTP ${status}`);
    this.name = 'CentralError';
    this.status = status;
    this.error = body?.error ?? 'server_error';
    this.description = body?.error_description;
    this.body = body;
  }
}

const JWKS_FILE = 'jwks.json';

/**
 * @param {{ options: ReturnType<typeof import('./config.js').resolveOptions>, state: ReturnType<typeof import('./state.js').createStateDir> }} deps
 */
export function createCentralClient({ options, state }) {
  const { issuer, clientId, clientSecret, serverId, healthCheck, jwksRefetchMinIntervalSeconds, log } = options;
  const doFetch = options.fetch;
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;

  /** @type {Record<string, any> | null} */
  let discovery = null;
  /** @type {{ keys: object[] } | null} */
  let jwks = null;
  let keySet = null;
  let lastJwksFetch = 0;

  const headers = (extra = {}) => ({
    authorization: basic,
    [SERVER_ID_HEADER]: serverId,
    [SERVER_TIME_HEADER]: String(Date.now()),
    ...extra,
  });

  async function request(url, init = {}) {
    let res;
    try {
      res = await doFetch(url, { ...init, signal: AbortSignal.timeout(healthCheck.timeoutMs) });
    } catch (error) {
      throw new CentralUnavailableError(`license server unreachable (${error.cause?.code ?? error.name})`, error);
    }
    if (res.status >= 500 || res.status === 404) {
      await res.body?.cancel();
      throw new CentralUnavailableError(`license server answered ${res.status}`);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new CentralUnavailableError(`license server sent a non-JSON answer (${res.status})`);
    }
    if (!res.ok) throw new CentralError(res.status, body);
    return body;
  }

  function setJwks(value) {
    jwks = value;
    keySet = createLocalJWKSet(value);
  }

  async function loadDiscovery() {
    const doc = await request(`${issuer}/.well-known/openid-configuration`);
    if (doc.issuer !== issuer) {
      throw new CentralUnavailableError(`discovery issuer "${doc.issuer}" does not match the configured issuer "${issuer}"`);
    }
    discovery = doc;
    return doc;
  }

  async function fetchJwks() {
    if (!discovery) await loadDiscovery();
    const value = await request(discovery.jwks_uri);
    lastJwksFetch = Date.now();
    setJwks(value);
    await state.writeJson(JWKS_FILE, { discovery, jwks: value, fetchedAt: lastJwksFetch });
    return value;
  }

  const endpoint = (path) => `${issuer}${path}`;

  return {
    /** Loads discovery and JWKS from the disk cache. Never touches the network. */
    async loadCache() {
      const cached = await state.readJson(JWKS_FILE);
      if (cached?.jwks?.keys) {
        discovery = cached.discovery;
        setJwks(cached.jwks);
        lastJwksFetch = 0; // allow an immediate refresh once online
      }
      return Boolean(cached);
    },

    /** Health check (design D11): discovery plus JWKS; refreshes both caches. */
    async check() {
      await loadDiscovery();
      if (!jwks || Date.now() - lastJwksFetch > 3600_000) await fetchJwks();
    },

    get discovery() {
      return discovery;
    },

    get hasKeys() {
      return Boolean(keySet);
    },

    /**
     * Key resolver for jose. Unknown kid → one rate-limited refetch, then reject (spec server-integration).
     * @type {(header: { kid?: string, alg?: string }, token: unknown) => Promise<CryptoKey>}
     */
    async getKey(header, token) {
      if (keySet) {
        try {
          return await keySet(header, token);
        } catch (error) {
          if (error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error;
        }
      }
      if (Date.now() - lastJwksFetch < jwksRefetchMinIntervalSeconds * 1000) {
        const e = /** @type {Error & { code?: string }} */ (new Error('signing key not found in JWKS'));
        e.code = 'ERR_JWKS_NO_MATCHING_KEY';
        throw e;
      }
      lastJwksFetch = Date.now();
      try {
        await fetchJwks();
      } catch (error) {
        log('JWKS refetch failed', error.message);
      }
      if (!keySet) {
        const e = /** @type {Error & { code?: string }} */ (new Error('no JWKS available'));
        e.code = 'ERR_JWKS_NO_MATCHING_KEY';
        throw e;
      }
      return keySet(header, token);
    },

    tokenEndpoint() {
      return discovery?.token_endpoint ?? endpoint('/token');
    },

    /** Password relay grant (docs/protocol.md section 2). */
    relayLogin({ username, password, ofk, endUserIp }) {
      const body = new URLSearchParams({ grant_type: PASSWORD_RELAY_GRANT, username, password, scope: 'openid' });
      if (ofk) body.set('ofk', ofk);
      if (endUserIp) body.set('end_user_ip', endUserIp);
      return request(this.tokenEndpoint(), {
        method: 'POST',
        headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: body.toString(),
      });
    },

    refresh(refreshToken) {
      return request(this.tokenEndpoint(), {
        method: 'POST',
        headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
      });
    },

    logout({ refreshToken, sid }) {
      return request(endpoint(LICENSE_SERVER_PATHS.SESSION_LOGOUT), {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(refreshToken ? { refresh_token: refreshToken } : { sid }),
      });
    },

    lease() {
      return request(endpoint(LICENSE_SERVER_PATHS.LEASE), { headers: headers() });
    },

    accounts(since) {
      return request(`${endpoint(LICENSE_SERVER_PATHS.ACCOUNTS)}?since=${encodeURIComponent(since)}`, { headers: headers() });
    },

    uploadJournal(payload) {
      return request(endpoint(LICENSE_SERVER_PATHS.OFFLINE_EVENTS), {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
      });
    },
  };
}
