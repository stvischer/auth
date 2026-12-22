// Command line for operators and the sandbox: start, migrate, seed, accounts, servers, licenses, keys.
// Configuration comes from environment variables (see README).
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import * as admin from './admin.js';
import { createDatabase, isEmpty, migrate } from './db/index.js';
import { rotateSigningKey } from './keys.js';
import { createLicenseServer } from './server.js';
import { DEFAULTS } from './config.js';

const HELP = `Usage: license-server <command> [options]

  start                                   run the server (env: ISSUER, DATABASE_URL, KEYS_DIR, PORT, ...)
  migrate                                 apply database migrations
  seed <file.json> [--if-empty]           create customers, licenses, clients and accounts (\${VAR} from env)
  account add <email> --customer <id> --password <pw> [--name <name>]
  account password <email> --password <pw>
  account disable|enable <email>
  server list [--customer <id>]           customer server UUIDs with first/last contact
  server block|unblock <uuid>
  license show|suspend|resume <customer>
  license grace <customer> <duration>     lease grace period, e.g. 72h, 10m, 600
  license expire <customer> <ISO date|now|never>
  customer offline-login <customer> on|off
  keys rotate                             new signing key; restart the server to use it

Environment:
  DATABASE_URL  mariadb://, mysql://, postgres:// or sqlite:/path/file.db  (all commands)
  ISSUER        public issuer URL                          (start)
  KEYS_DIR      directory for keys.json                    (start, keys)
  PORT          default 3000                               (start)
  REDIS_URL     publish session events on Redis            (start, optional)
  ACCESS_TOKEN_TTL_S, REFRESH_TOKEN_TTL_S, LEASE_GRACE_PERIOD_S, KEY_ROTATION_OVERLAP_S,
  OUTBOX_POLL_INTERVAL_MS, CLOCK_DRIFT_ALERT_MS           (start, optional; see README for defaults)
  METRICS_TOKEN bearer token for /metrics, >= 32 chars; unset: /metrics is off (start, optional)
  ALLOW_INSECURE_LOCALHOST=true  allow http:// issuer on *.localhost (development only)
  SEED_FILE     seed this file at start when the database is empty (optional)`;

export class CliError extends Error {}

/** "72h", "10m", "30s", "2d" or plain seconds → seconds. */
export function parseDuration(text) {
  const m = /^(\d+)\s*([smhd]?)$/.exec(String(text).trim());
  if (!m) throw new CliError(`invalid duration "${text}" (use e.g. 600, 10m, 72h, 3d)`);
  const factor = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
  const seconds = Number(m[1]) * factor;
  if (seconds < 1) throw new CliError('duration must be at least 1 second');
  return seconds;
}

const intEnv = (env, name) => {
  if (env[name] === undefined || env[name] === '') return undefined;
  const n = Number(env[name]);
  if (!Number.isInteger(n) || n < 1) throw new CliError(`${name} must be a positive integer, got "${env[name]}"`);
  return n;
};

function requireEnv(env, name) {
  if (!env[name]) throw new CliError(`${name} is required`);
  return env[name];
}

/**
 * Options for createLicenseServer() from environment variables.
 * @returns {import('./config.js').LicenseServerOptions}
 */
export function optionsFromEnv(env) {
  const options = {
    issuer: requireEnv(env, 'ISSUER'),
    databaseUrl: requireEnv(env, 'DATABASE_URL'),
    keysDir: requireEnv(env, 'KEYS_DIR'),
    redisUrl: env.REDIS_URL || undefined,
    allowInsecureLocalhost: env.ALLOW_INSECURE_LOCALHOST === 'true',
    accessTokenTtlSeconds: intEnv(env, 'ACCESS_TOKEN_TTL_S'),
    refreshTokenTtlSeconds: intEnv(env, 'REFRESH_TOKEN_TTL_S'),
    defaultLeaseGraceSeconds: intEnv(env, 'LEASE_GRACE_PERIOD_S'),
    keyRotationOverlapSeconds: intEnv(env, 'KEY_ROTATION_OVERLAP_S'),
    outboxPollIntervalMs: intEnv(env, 'OUTBOX_POLL_INTERVAL_MS'),
    clockDriftAlertMs: intEnv(env, 'CLOCK_DRIFT_ALERT_MS'),
    metricsToken: env.METRICS_TOKEN || undefined,
  };
  return /** @type {import('./config.js').LicenseServerOptions} */ (Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)));
}

async function withPool(env, fn) {
  const pool = await createDatabase(requireEnv(env, 'DATABASE_URL'), { connectionLimit: 2 });
  try {
    await migrate(pool);
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

async function seedFile(pool, file, env, { ifEmpty, log }) {
  if (ifEmpty && !(await isEmpty(pool))) {
    log('database already seeded, skipping');
    return { skipped: true };
  }
  const data = admin.expandEnv(JSON.parse(await readFile(file, 'utf8')), env);
  return admin.seed(pool, data, { defaultLeaseGraceSeconds: intEnv(env, 'LEASE_GRACE_PERIOD_S') ?? DEFAULTS.defaultLeaseGraceSeconds, log });
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @param {{ log?: (...a: unknown[]) => void, out?: (s: string) => void }} [io]
 */
export async function runCli(argv, env, { log = console.error, out = (s) => console.log(s) } = {}) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      customer: { type: 'string' },
      password: { type: 'string' },
      name: { type: 'string' },
      'if-empty': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, sub, ...rest] = positionals;
  if (!command || values.help || command === 'help') return out(HELP);

  switch (command) {
    case 'start': {
      const server = await createLicenseServer(optionsFromEnv(env));
      if (env.SEED_FILE) await seedFile(server.pool, env.SEED_FILE, env, { ifEmpty: true, log });
      const port = intEnv(env, 'PORT') ?? 3000;
      await server.listen(port);
      log(`license server listening on ${port}, issuer ${server.options.issuer}`);
      const stop = async (signal) => {
        log(`${signal} received, shutting down`);
        setTimeout(() => process.exit(1), 5000).unref();
        await server.close();
        process.exit(0);
      };
      process.on('SIGTERM', () => stop('SIGTERM'));
      process.on('SIGINT', () => stop('SIGINT'));
      return server;
    }
    case 'migrate':
      return withPool(env, async () => out(`migrations up to date`));
    case 'seed': {
      if (!sub) throw new CliError('usage: seed <file.json> [--if-empty]');
      return withPool(env, async (pool) => out(JSON.stringify(await seedFile(pool, sub, env, { ifEmpty: values['if-empty'], log }))));
    }
    case 'account': {
      const email = rest[0];
      if (!email) throw new CliError('usage: account add|password|disable|enable <email> ...');
      return withPool(env, async (pool) => {
        if (sub === 'add') {
          if (!values.customer || !values.password) throw new CliError('account add needs --customer and --password');
          const { id } = await admin.addAccount(pool, { customerId: values.customer, email, password: values.password, name: values.name });
          return out(`created ${email} (sub ${id}) for customer ${values.customer}`);
        }
        if (sub === 'password') {
          if (!values.password) throw new CliError('account password needs --password');
          await admin.changePassword(pool, email, values.password);
          return out(`password of ${email} changed`);
        }
        if (sub === 'disable' || sub === 'enable') {
          await admin.setAccountDisabled(pool, email, sub === 'disable');
          return out(`${email} ${sub}d`);
        }
        throw new CliError(`unknown account command "${sub}"`);
      });
    }
    case 'server':
      return withPool(env, async (pool) => {
        if (sub === 'list') {
          const servers = await admin.listServers(pool, values.customer);
          if (values.json) return out(JSON.stringify(servers));
          if (!servers.length) return out('no customer servers registered yet');
          for (const s of servers) {
            out(
              `${s.id}  ${s.customerId.padEnd(12)} ${s.blocked ? 'BLOCKED ' : ''}first ${s.firstContactAt.toISOString()}  last ${s.lastContactAt.toISOString()}${s.lastDriftMs != null ? `  drift ${s.lastDriftMs} ms` : ''}`,
            );
          }
          return;
        }
        if (sub === 'block' || sub === 'unblock') {
          if (!rest[0]) throw new CliError(`usage: server ${sub} <uuid>`);
          await admin.setServerBlocked(pool, rest[0], sub === 'block');
          return out(`server ${rest[0]} ${sub}ed`);
        }
        throw new CliError(`unknown server command "${sub}"`);
      });
    case 'license': {
      const customer = rest[0];
      if (!customer) throw new CliError('usage: license show|suspend|resume|grace|expire <customer> ...');
      return withPool(env, async (pool) => {
        if (sub === 'show') {
          const l = await admin.licenseStatus(pool, customer);
          return out(JSON.stringify({ ...l, expiresAt: l.expiresAt?.toISOString() ?? null }));
        }
        if (sub === 'suspend') {
          const { revoked } = await admin.suspendLicense(pool, customer);
          return out(`license of ${customer} suspended, ${revoked} session(s) revoked`);
        }
        if (sub === 'resume') {
          await admin.resumeLicense(pool, customer);
          return out(`license of ${customer} active`);
        }
        if (sub === 'grace') {
          const seconds = parseDuration(rest[1] ?? '');
          await admin.setLeaseGrace(pool, customer, seconds);
          return out(`lease grace period of ${customer} set to ${seconds} s`);
        }
        if (sub === 'expire') {
          const when = rest[1];
          if (!when) throw new CliError('usage: license expire <customer> <ISO date|now|never>');
          const date = when === 'never' ? null : when === 'now' ? new Date() : new Date(when);
          if (date && Number.isNaN(date.getTime())) throw new CliError(`invalid date "${when}"`);
          await admin.setLicenseExpiry(pool, customer, date);
          return out(`license of ${customer} expires ${date ? date.toISOString() : 'never'}`);
        }
        throw new CliError(`unknown license command "${sub}"`);
      });
    }
    case 'customer': {
      if (sub !== 'offline-login' || !rest[0] || !['on', 'off'].includes(rest[1])) {
        throw new CliError('usage: customer offline-login <customer> on|off');
      }
      return withPool(env, async (pool) => {
        await admin.setOfflineLogin(pool, rest[0], rest[1] === 'on');
        out(`offline login for ${rest[0]} ${rest[1]}`);
      });
    }
    case 'keys': {
      if (sub !== 'rotate') throw new CliError('usage: keys rotate');
      const kid = await rotateSigningKey(requireEnv(env, 'KEYS_DIR'), {
        overlapSeconds: intEnv(env, 'KEY_ROTATION_OVERLAP_S') ?? DEFAULTS.keyRotationOverlapSeconds,
      });
      return out(`new signing key ${kid}; restart the license server to sign with it`);
    }
    default:
      throw new CliError(`unknown command "${command}"\n\n${HELP}`);
  }
}
