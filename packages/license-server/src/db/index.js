// MariaDB access: pool, migrations and a transaction helper.
import * as mariadb from 'mariadb';
import { MIGRATIONS } from './migrations.js';

/**
 * @typedef {import('mariadb').Pool} Pool
 * @typedef {import('mariadb').PoolConnection} Connection
 * @typedef {Pool | Connection} Queryable
 */

/**
 * Creates a connection pool from a `mariadb://user:pass@host:port/db` URL.
 * @param {string} url
 * @param {{ connectionLimit?: number }} [options]
 * @returns {Pool}
 */
export function createPool(url, { connectionLimit = 10 } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'mariadb:' && u.protocol !== 'mysql:') {
    throw new Error(`database URL must start with mariadb:// (got ${u.protocol})`);
  }
  const pool = mariadb.createPool({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
    connectionLimit,
    // DATETIME columns hold UTC wall time. The session runs in UTC so CURRENT_TIMESTAMP agrees,
    // and Dates are converted explicitly both ways (the driver itself uses the host's local zone).
    timezone: '+00:00',
    typeCast: readUtcDates,
    bigIntAsNumber: true,
    insertIdAsNumber: true,
    decimalAsNumber: true,
    // JSON columns come back as objects.
    autoJsonMap: true,
    jsonStrings: false,
  });
  return utcQueryable(pool, true);
}

/** typeCast: DATETIME/TIMESTAMP text → Date, read as UTC. */
function readUtcDates(column, next) {
  if (column.type === 'DATETIME' || column.type === 'TIMESTAMP') {
    const text = column.string();
    return text === null ? null : new Date(`${text.replace(' ', 'T')}Z`);
  }
  return next();
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Date → 'YYYY-MM-DD HH:MM:SS.mmm' in UTC. */
export function toUtcDatetime(d) {
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`
  );
}

const convertParams = (values) =>
  Array.isArray(values) ? values.map((v) => (v instanceof Date ? toUtcDatetime(v) : Array.isArray(v) ? convertParams(v) : v)) : values;

/** Wraps query() so Date parameters are sent as UTC; for pools, getConnection() is wrapped too. */
function utcQueryable(target, isPool = false) {
  const query = target.query.bind(target);
  target.query = (sql, values) => query(sql, convertParams(values));
  if (isPool) {
    const getConnection = target.getConnection.bind(target);
    target.getConnection = async () => utcQueryable(await getConnection());
  }
  return target;
}

/**
 * Runs `fn` inside a transaction and commits, or rolls back on error.
 * @template T
 * @param {Pool} pool
 * @param {(conn: Connection) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function transaction(pool, fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

/**
 * Applies pending migrations. Safe to run concurrently: a named lock serializes runners.
 * @param {Pool} pool
 * @param {{ log?: (msg: string) => void }} [options]
 * @returns {Promise<number[]>} versions applied
 */
export async function migrate(pool, { log = () => {} } = {}) {
  const conn = await pool.getConnection();
  try {
    await conn.query("SELECT GET_LOCK('license_server_migrate', 60)");
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INT NOT NULL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB`);
    const rows = await conn.query('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    const applied = [];
    for (const migration of MIGRATIONS) {
      if (done.has(migration.version)) continue;
      // MariaDB commits DDL implicitly, so a migration is not atomic. Each statement is idempotent
      // enough for a re-run after a crash to fail loudly rather than corrupt data.
      for (const sql of migration.statements) await conn.query(sql);
      await conn.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [migration.version, migration.name]);
      log(`applied migration ${migration.version}: ${migration.name}`);
      applied.push(migration.version);
    }
    return applied;
  } finally {
    await conn.query("SELECT RELEASE_LOCK('license_server_migrate')").catch(() => {});
    conn.release();
  }
}

/** True when no customer exists yet (used by the sandbox to decide whether to seed). */
export async function isEmpty(pool) {
  const [row] = await pool.query('SELECT COUNT(*) AS n FROM customers');
  return Number(row.n) === 0;
}
