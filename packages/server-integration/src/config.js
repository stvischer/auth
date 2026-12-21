// Options of createAuthServer() with their defaults (design D4, D11: every timer is configuration).
import { createTrustedProxies } from './http-util.js';

/**
 * @typedef {object} AuthServerOptions
 * @property {string} serverId          SERVER_ID: UUID of this customer server (required)
 * @property {string} issuer            License server issuer URL (required)
 * @property {string} audience          This customer's audience / resource identifier (required)
 * @property {string} clientId          OAuth client id of this customer at the license server (required)
 * @property {string} clientSecret      Its client secret (required)
 * @property {string} stateDir          Directory for persistent state: keys, JWKS cache, lease, store (required)
 * @property {string} [publicUrl]       Public URL of this customer server; issuer of offline tokens. Default: audience
 * @property {string[]} [redirectUris]  Extra allowed redirect URIs besides the public URL's origin
 * @property {boolean} [offlineLogin]   Store credentials at login and allow offline login. Default false
 * @property {string} [offlineStoreKey] Encryption key for the credential store; required when offlineLogin is true
 * @property {import('./credentials.js').CredentialStoreAdapter} [credentialStore] Custom credential store adapter (see README)
 * @property {string} [redisUrl]        Redis for denylist, cutoffs and event fan-out across instances
 * @property {number} [accessTokenTtlSeconds]       Central access-token lifetime, for the denylist TTL. Default 300
 * @property {number} [offlineTokenTtlSeconds]      Offline access-token lifetime. Default 900
 * @property {number} [leaseFetchIntervalSeconds]   Default 3600
 * @property {number} [accountSyncIntervalSeconds]  Default: leaseFetchIntervalSeconds
 * @property {{ intervalSeconds?: number, failuresToOffline?: number, successesToOnline?: number, timeoutMs?: number }} [healthCheck]
 * @property {number} [offlineSessionMaxAgeSeconds] Default 43200 (12 h)
 * @property {number} [reauthGraceSeconds]          Default 600
 * @property {number} [leewaySeconds]               Clock-skew leeway for token checks. Default 30
 * @property {number} [jwksRefetchMinIntervalSeconds] Rate limit for unknown-kid refetches. Default 30
 * @property {number} [authorizationCodeTtlSeconds] Default 60
 * @property {{ intervalSeconds?: number, authTimeoutSeconds?: number }} [webSocket]  Defaults 30 / 10
 * @property {{ account?: RateLimit, ip?: RateLimit }} [rateLimits]
 * @property {string[]} [trustedProxies]  Reverse proxies whose X-Forwarded-For is believed: IPs, CIDR ranges or
 *   "loopback". Default none: the header is ignored and the socket address counts for rate limits.
 * @property {{ title?: string, css?: string, logoUrl?: string }} [loginForm]
 * @property {boolean} [allowInsecureLocalhost]  Permit http:// on *.localhost only. Default false
 * @property {(...args: unknown[]) => void} [log]
 * @property {typeof fetch} [fetch]
 *
 * @typedef {{ max: number, windowSeconds: number }} RateLimit
 */

export const DEFAULTS = Object.freeze({
  accessTokenTtlSeconds: 300,
  offlineTokenTtlSeconds: 900,
  leaseFetchIntervalSeconds: 3600,
  healthCheck: Object.freeze({ intervalSeconds: 15, failuresToOffline: 3, successesToOnline: 2, timeoutMs: 5000 }),
  offlineSessionMaxAgeSeconds: 12 * 3600,
  reauthGraceSeconds: 600,
  leewaySeconds: 30,
  jwksRefetchMinIntervalSeconds: 30,
  authorizationCodeTtlSeconds: 60,
  webSocket: Object.freeze({ intervalSeconds: 30, authTimeoutSeconds: 10 }),
  rateLimits: Object.freeze({
    account: Object.freeze({ max: 10, windowSeconds: 60 }),
    ip: Object.freeze({ max: 30, windowSeconds: 60 }),
  }),
  offlineLogin: false,
  allowInsecureLocalhost: false,
});

export class ConfigurationError extends Error {
  /** @param {string} message @param {string} [option] */
  constructor(message, option) {
    super(message);
    this.name = 'ConfigurationError';
    this.option = option;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isLocalhost = (h) => h === 'localhost' || h.endsWith('.localhost');

function checkUrl(name, value, allowInsecureLocalhost) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigurationError(`${name} must be an absolute URL, got "${value}"`, name);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && allowInsecureLocalhost && isLocalhost(url.hostname)) return url;
  throw new ConfigurationError(`${name} must use https (got ${value}); http:// is only allowed for *.localhost with allowInsecureLocalhost`, name);
}

// Durations may be fractional (tests run timers in milliseconds); they must be positive numbers.
const positiveInt = (name, v) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new ConfigurationError(`${name} must be a positive number, got ${v}`, name);
  return v;
};

/**
 * Validates options and fills in defaults. Throws ConfigurationError naming the option.
 * @param {AuthServerOptions} options
 */
export function resolveOptions(options) {
  if (!options || typeof options !== 'object') throw new ConfigurationError('options are required');
  if (!options.serverId) throw new ConfigurationError('SERVER_ID (option serverId) is required: set a UUID in the server .env', 'serverId');
  if (!UUID.test(options.serverId)) {
    throw new ConfigurationError(`SERVER_ID (option serverId) must be a UUID, got "${options.serverId}"`, 'serverId');
  }
  for (const key of ['issuer', 'audience', 'clientId', 'clientSecret', 'stateDir']) {
    if (!options[key]) throw new ConfigurationError(`option ${key} is required`, key);
  }
  const o = {
    ...DEFAULTS,
    log: (...args) => console.log(new Date().toISOString(), '[auth-server]', ...args),
    fetch: globalThis.fetch,
    redirectUris: [],
    trustedProxies: [],
    loginForm: {},
    ...options,
    healthCheck: { ...DEFAULTS.healthCheck, ...options.healthCheck },
    webSocket: { ...DEFAULTS.webSocket, ...options.webSocket },
    rateLimits: {
      account: { ...DEFAULTS.rateLimits.account, ...options.rateLimits?.account },
      ip: { ...DEFAULTS.rateLimits.ip, ...options.rateLimits?.ip },
    },
  };
  o.serverId = o.serverId.toLowerCase();
  o.issuer = o.issuer.replace(/\/$/, '');
  checkUrl('issuer', o.issuer, o.allowInsecureLocalhost);
  o.publicUrl = (o.publicUrl ?? o.audience).replace(/\/$/, '');
  checkUrl('publicUrl', o.publicUrl, o.allowInsecureLocalhost);
  for (const uri of o.redirectUris) checkUrl('redirectUris', uri, o.allowInsecureLocalhost);
  if (!Array.isArray(o.trustedProxies)) throw new ConfigurationError('trustedProxies must be an array', 'trustedProxies');
  try {
    createTrustedProxies(o.trustedProxies);
  } catch (error) {
    throw new ConfigurationError(`trustedProxies: ${error.message}`, 'trustedProxies');
  }
  o.accountSyncIntervalSeconds ??= o.leaseFetchIntervalSeconds;
  for (const key of [
    'accessTokenTtlSeconds',
    'offlineTokenTtlSeconds',
    'leaseFetchIntervalSeconds',
    'accountSyncIntervalSeconds',
    'offlineSessionMaxAgeSeconds',
    'reauthGraceSeconds',
    'authorizationCodeTtlSeconds',
  ]) {
    positiveInt(key, o[key]);
  }
  positiveInt('healthCheck.intervalSeconds', o.healthCheck.intervalSeconds);
  positiveInt('healthCheck.failuresToOffline', o.healthCheck.failuresToOffline);
  positiveInt('healthCheck.successesToOnline', o.healthCheck.successesToOnline);
  positiveInt('webSocket.intervalSeconds', o.webSocket.intervalSeconds);
  positiveInt('webSocket.authTimeoutSeconds', o.webSocket.authTimeoutSeconds);
  if (o.offlineLogin && !o.offlineStoreKey && !o.credentialStore) {
    throw new ConfigurationError('offlineStoreKey is required when offlineLogin is true', 'offlineStoreKey');
  }
  if (o.offlineStoreKey && String(o.offlineStoreKey).length < 16) {
    throw new ConfigurationError('offlineStoreKey must be at least 16 characters', 'offlineStoreKey');
  }
  return o;
}
