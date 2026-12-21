// Environment → configuration for the sandbox customer server (design C2).
// This file is the only place that knows the option names of @stvischer/auth-server:
// when the package renames an option, change the table below and nothing else.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

export class ConfigError extends Error {
  /** @param {string[]} problems one line per problem, each naming its variable */
  constructor(problems) {
    super(`Invalid customer-server configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Parsers return the parsed value or throw an Error whose message completes "<VAR> must be …".
const parse = {
  string: (v) => v,
  uuid(v) {
    if (!UUID.test(v)) throw new Error(`be a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx), got "${v}"`);
    return v.toLowerCase();
  },
  httpUrl(v) {
    let url;
    try {
      url = new URL(v);
    } catch {
      throw new Error(`be an absolute URL, got "${v}"`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`be an http(s) URL, got "${v}"`);
    return url.href.replace(/\/$/, '');
  },
  boolean(v) {
    if (v === 'true') return true;
    if (v === 'false') return false;
    throw new Error(`be "true" or "false", got "${v}"`);
  },
  positiveInt(v) {
    if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`be a positive whole number, got "${v}"`);
    return Number(v);
  },
  /** Comma-separated values, e.g. `10.231.0.0/24,loopback`. */
  list: (v) =>
    v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  port(v) {
    const n = Number(v);
    if (!/^\d+$/.test(v) || n < 1 || n > 65535) throw new Error(`be a port number (1-65535), got "${v}"`);
    return n;
  },
};

/**
 * One row per environment variable: [variable, target path, parser, flags].
 * Targets starting with `auth.` are options for createAuthServer(); `server.` are ours.
 * Optional variables that are unset are left out, so the package's defaults apply.
 */
const TABLE = [
  ['SERVER_ID', 'auth.serverId', parse.uuid, { required: true }],
  ['ISSUER_URL', 'auth.issuer', parse.httpUrl, { required: true }],
  ['PUBLIC_URL', 'server.publicUrl', parse.httpUrl, { required: true }],
  ['CLIENT_ID', 'auth.clientId', parse.string, { required: true }],
  ['CLIENT_SECRET', 'auth.clientSecret', parse.string, { required: true, secret: true }],
  ['INSTANCE', 'server.instance', parse.string, { required: true }],
  ['STATE_DIR', 'auth.stateDir', parse.string, { required: true }],
  ['PORT', 'server.port', parse.port, { default: '3000' }],
  ['OFFLINE_LOGIN', 'auth.offlineLogin', parse.boolean, { default: 'false' }],
  ['OFFLINE_STORE_KEY', 'auth.offlineStoreKey', parse.string, { secret: true }],
  ['REDIS_URL', 'auth.redisUrl', parse.string, { secret: true }],
  // Caddy in front of the customer servers: its X-Forwarded-For counts for the login rate limits.
  ['TRUSTED_PROXIES', 'auth.trustedProxies', parse.list, {}],
  // Timing values from sandbox/profiles/*.env (test-environment design S5).
  ['ACCESS_TOKEN_TTL_S', 'auth.accessTokenTtlSeconds', parse.positiveInt, {}],
  ['OFFLINE_TOKEN_TTL_S', 'auth.offlineTokenTtlSeconds', parse.positiveInt, {}],
  ['LEASE_FETCH_INTERVAL_S', 'auth.leaseFetchIntervalSeconds', parse.positiveInt, {}],
  ['HEALTH_CHECK_INTERVAL_S', 'auth.healthCheck.intervalSeconds', parse.positiveInt, {}],
  ['HEALTH_CHECK_FAILURES_TO_OFFLINE', 'auth.healthCheck.failuresToOffline', parse.positiveInt, {}],
  ['HEALTH_CHECK_SUCCESSES_TO_ONLINE', 'auth.healthCheck.successesToOnline', parse.positiveInt, {}],
  ['OFFLINE_SESSION_MAX_AGE_S', 'auth.offlineSessionMaxAgeSeconds', parse.positiveInt, {}],
  ['REAUTH_GRACE_S', 'auth.reauthGraceSeconds', parse.positiveInt, {}],
];

const SECRET_VARS = new Set(TABLE.filter(([, , , f]) => f.secret).map(([name]) => name));

function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) node = node[key] ??= {};
  node[keys.at(-1)] = value;
}

/**
 * Reads the configuration from an environment object. Throws ConfigError listing every problem.
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env) {
  const config = {
    server: {
      demoAppDir: path.join(REPO_ROOT, 'sandbox', 'demo-app'),
      clientDir: path.join(REPO_ROOT, 'packages', 'client', 'src'),
    },
    auth: {
      // Plain-HTTP issuer and URLs on *.localhost only (auth change task 1.10). The package warns at start.
      allowInsecureLocalhost: true,
    },
    /** @type {Record<string, string>} raw values, for describeConfig() */
    env: {},
  };
  const problems = [];

  for (const [name, target, parser, flags] of TABLE) {
    const raw = env[name]?.trim() || flags.default;
    if (raw === undefined || raw === '') {
      if (flags.required) problems.push(`${name} is required but not set`);
      continue;
    }
    config.env[name] = raw;
    try {
      setPath(config, target, parser(raw));
    } catch (error) {
      problems.push(`${name} must ${error.message}`);
    }
  }

  if (config.auth.offlineLogin === true && !config.auth.offlineStoreKey) {
    problems.push('OFFLINE_STORE_KEY is required when OFFLINE_LOGIN=true');
  }
  if (config.server.publicUrl) {
    // One source of truth: the audience is the customer server's public origin (matches sandbox/seeds/ruefa.json).
    config.auth.audience = new URL(config.server.publicUrl).origin;
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

/** The resolved configuration with secrets masked, for the start-up log. */
export function describeConfig(config) {
  const variables = Object.fromEntries(Object.entries(config.env).map(([name, value]) => [name, SECRET_VARS.has(name) ? '***' : value]));
  return { variables, audience: config.auth.audience, allowInsecureLocalhost: config.auth.allowInsecureLocalhost };
}

/** Fails with a ConfigError naming STATE_DIR when the state directory can't be written. */
export async function checkStateDir(dir) {
  const probe = path.join(dir, `.write-test-${process.pid}`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(probe, '');
    await rm(probe);
  } catch (error) {
    throw new ConfigError([`STATE_DIR "${dir}" is not writable (${error.code ?? error.message})`]);
  }
}
