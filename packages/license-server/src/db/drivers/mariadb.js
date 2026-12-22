// MariaDB and MySQL (design D7): one connector, the dialect follows the server's VERSION().
import * as mariadb from 'mariadb';
import { parseUtcDatetime } from '../columns.js';
import { queryable, retrying } from '../sql.js';

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Date → 'YYYY-MM-DD HH:MM:SS.mmm' in UTC. */
export function toUtcDatetime(d) {
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`
  );
}

/** typeCast: DATETIME/TIMESTAMP text → Date, read as UTC (the connector itself would use the host's zone). */
function readUtcDates(column, next) {
  if (column.type === 'DATETIME' || column.type === 'TIMESTAMP') {
    const text = column.string();
    return text === null ? null : parseUtcDatetime(text);
  }
  return next();
}

const toParam = (v) => (v instanceof Date ? toUtcDatetime(v) : v === undefined ? null : v);

/** Raw connector result → rows or { affectedRows, insertId }. */
function shape(result) {
  if (Array.isArray(result)) return result;
  return { affectedRows: Number(result.affectedRows ?? 0), insertId: result.insertId === undefined ? undefined : Number(result.insertId) };
}

// ER_LOCK_DEADLOCK, and the SQL state for serialization failures.
const retryable = (error) => error?.errno === 1213 || error?.sqlState === '40001';

const MIGRATION_LOCK = 'license_server_migrate';

/**
 * @param {URL} url  mariadb:// or mysql://
 * @param {{ connectionLimit?: number }} [options]
 */
export async function createMariaDbDriver(url, { connectionLimit = 10 } = {}) {
  const pool = mariadb.createPool({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
    connectionLimit,
    // DATETIME columns hold UTC wall time. The session runs in UTC so defaults agree with it.
    timezone: '+00:00',
    typeCast: readUtcDates,
    bigIntAsNumber: true,
    insertIdAsNumber: true,
    decimalAsNumber: true,
    // JSON columns come back as objects.
    autoJsonMap: true,
    jsonStrings: false,
    // MySQL 8 authenticates with caching_sha2_password; without TLS the connector needs the server's key.
    allowPublicKeyRetrieval: url.searchParams.get('allowPublicKeyRetrieval') === 'true',
    ...(url.searchParams.get('ssl') === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
  });

  let version;
  try {
    const [row] = await pool.query('SELECT VERSION() AS v');
    version = String(row.v);
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
  const dialect = /mariadb/i.test(version) ? 'mariadb' : 'mysql';

  const over = (target) => queryable(dialect, async (sql, params) => shape(await target.query(sql, params.map(toParam))));
  const base = over(pool);

  return {
    ...base,
    serverVersion: version,

    /**
     * Runs `fn` in a transaction on one connection; commits, or rolls back on error.
     * A deadlocked transaction is run again (design D5).
     */
    async transaction(fn) {
      return retrying(async () => {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const result = await fn(over(conn));
          await conn.commit();
          return result;
        } catch (error) {
          await conn.rollback().catch(() => {});
          throw error;
        } finally {
          conn.release();
        }
      }, retryable);
    },

    /**
     * Runs `fn` while holding the migration lock. MariaDB commits DDL implicitly, so `atomic` is
     * only a grouping here: a migration cut short by a crash fails loudly on the next run.
     */
    async migrationLock(fn) {
      const conn = await pool.getConnection();
      try {
        await conn.query('SELECT GET_LOCK(?, 60)', [MIGRATION_LOCK]);
        const q = over(conn);
        return await fn({ ...q, atomic: (f) => f(q) });
      } finally {
        await conn.query('SELECT RELEASE_LOCK(?)', [MIGRATION_LOCK]).catch(() => {});
        conn.release();
      }
    },

    async ping() {
      await pool.query('SELECT 1');
    },

    async close() {
      await pool.end();
    },
  };
}
