// License server options and their defaults (design D4, D6, D11 "every timer is configuration").

/**
 * @typedef {object} LicenseServerOptions
 * @property {string} issuer               Public issuer URL, e.g. https://license.example.com
 * @property {string} databaseUrl          mariadb://, mysql://, postgres://user:pass@host:port/db, or sqlite:/path/file.db
 * @property {string} keysDir              Directory for the signing key set (keys.json)
 * @property {string} [redisUrl]           Publishes session.revoked events on Redis when set
 * @property {number} [accessTokenTtlSeconds]       Default 300 (5 min)
 * @property {number} [idTokenTtlSeconds]           Default 300
 * @property {number} [refreshTokenTtlSeconds]      Default 1209600 (14 days)
 * @property {number} [keyRotationOverlapSeconds]   How long a retired key stays in the JWKS. Default 86400
 * @property {number} [defaultLeaseGraceSeconds]    Grace period for licenses created without one. Default 259200 (72 h)
 * @property {number} [outboxPollIntervalMs]        Default 500
 * @property {{ baseMs?: number, maxMs?: number, alertAfterAttempts?: number, maxAttempts?: number, timeoutMs?: number }} [backchannel]
 * @property {{ account?: RateLimit, ip?: RateLimit, server?: RateLimit }} [rateLimits]
 * @property {number} [clockDriftAlertMs]           Default 30000
 * @property {{ longSeconds?: number, repeatedCount?: number, repeatedWindowSeconds?: number }} [offlineAlerts]
 * @property {number} [cleanupIntervalSeconds]      Expired oidc rows cleanup. Default 300
 * @property {string} [metricsToken]                Bearer token for GET /metrics, at least 32 characters. Unset: /metrics is off (404)
 * @property {boolean} [allowInsecureLocalhost]     Permit http:// issuer and URIs on *.localhost only. Default false
 * @property {(alert: { type: string, [k: string]: unknown }) => void} [onAlert]
 * @property {(...args: unknown[]) => void} [log]
 *
 * @typedef {{ max: number, windowSeconds: number }} RateLimit
 */

export const DEFAULTS = Object.freeze({
  accessTokenTtlSeconds: 300,
  idTokenTtlSeconds: 300,
  refreshTokenTtlSeconds: 14 * 24 * 3600,
  keyRotationOverlapSeconds: 24 * 3600,
  defaultLeaseGraceSeconds: 72 * 3600,
  outboxPollIntervalMs: 500,
  backchannel: Object.freeze({ baseMs: 1000, maxMs: 5 * 60_000, alertAfterAttempts: 5, maxAttempts: 30, timeoutMs: 5000 }),
  rateLimits: Object.freeze({
    account: Object.freeze({ max: 10, windowSeconds: 60 }),
    ip: Object.freeze({ max: 30, windowSeconds: 60 }),
    server: Object.freeze({ max: 600, windowSeconds: 60 }),
  }),
  clockDriftAlertMs: 30_000,
  offlineAlerts: Object.freeze({ longSeconds: 3600, repeatedCount: 3, repeatedWindowSeconds: 24 * 3600 }),
  cleanupIntervalSeconds: 300,
  allowInsecureLocalhost: false,
});

export class ConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

const isLocalhost = (hostname) => hostname === 'localhost' || hostname.endsWith('.localhost');

/**
 * Checks that a URL is https, or http on *.localhost when the development flag is on.
 * @param {string} name
 * @param {string} value
 * @param {boolean} allowInsecureLocalhost
 */
export function assertSecureUrl(name, value, allowInsecureLocalhost) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigurationError(`${name} must be an absolute URL, got "${value}"`);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && allowInsecureLocalhost && isLocalhost(url.hostname)) return;
  if (url.protocol === 'http:') {
    throw new ConfigurationError(`${name} must use https (got ${value}). http:// is only allowed for *.localhost with allowInsecureLocalhost`);
  }
  throw new ConfigurationError(`${name} must be an http(s) URL, got "${value}"`);
}

/**
 * @param {LicenseServerOptions} options
 * @returns {Required<Omit<LicenseServerOptions, 'redisUrl' | 'metricsToken'>> & { redisUrl?: string, metricsToken?: string }}
 */
export function resolveOptions(options) {
  if (!options || typeof options !== 'object') throw new ConfigurationError('options are required');
  for (const key of ['issuer', 'databaseUrl', 'keysDir']) {
    if (!options[key]) throw new ConfigurationError(`${key} is required`);
  }
  const resolved = {
    ...DEFAULTS,
    log: (...args) => console.log(new Date().toISOString(), '[license-server]', ...args),
    onAlert: undefined,
    ...options,
    backchannel: { ...DEFAULTS.backchannel, ...options.backchannel },
    rateLimits: {
      account: { ...DEFAULTS.rateLimits.account, ...options.rateLimits?.account },
      ip: { ...DEFAULTS.rateLimits.ip, ...options.rateLimits?.ip },
      server: { ...DEFAULTS.rateLimits.server, ...options.rateLimits?.server },
    },
    offlineAlerts: { ...DEFAULTS.offlineAlerts, ...options.offlineAlerts },
  };
  resolved.issuer = resolved.issuer.replace(/\/$/, '');
  assertSecureUrl('issuer', resolved.issuer, resolved.allowInsecureLocalhost);
  for (const key of ['accessTokenTtlSeconds', 'idTokenTtlSeconds', 'refreshTokenTtlSeconds', 'defaultLeaseGraceSeconds']) {
    if (!Number.isInteger(resolved[key]) || resolved[key] < 1) throw new ConfigurationError(`${key} must be a positive integer`);
  }
  if (resolved.metricsToken !== undefined && (typeof resolved.metricsToken !== 'string' || resolved.metricsToken.length < 32)) {
    throw new ConfigurationError('metricsToken must be a string of at least 32 characters (e.g. openssl rand -hex 32)');
  }
  resolved.onAlert ??= (alert) => resolved.log('ALERT', JSON.stringify(alert));
  return resolved;
}
