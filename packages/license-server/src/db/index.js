// Database access (design D1, D7): picks a driver from the URL scheme, checks the server version,
// applies migrations, and offers a transaction helper. Everything else talks to the driver only.
import { MIGRATIONS } from './migrations.js';
import { parseVersion } from './sql.js';

export { toUtcDatetime } from './drivers/mariadb.js';

/**
 * @typedef {import('./sql.js').Dialect} Dialect
 * @typedef {import('./sql.js').Queryable} Queryable
 * @typedef {Queryable & {
 *   serverVersion: string,
 *   transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>,
 *   migrationLock<T>(fn: (conn: Queryable & { atomic<U>(f: (q: Queryable) => Promise<U>): Promise<U> }) => Promise<T>): Promise<T>,
 *   ping(): Promise<void>,
 *   close(): Promise<void>,
 *   end(): Promise<void>,
 * }} Database
 * @typedef {Database} Pool  Former name, kept for existing type imports.
 * @typedef {Queryable} Connection  Former name: what a transaction callback receives.
 */

export const SUPPORTED_SCHEMES = ['mariadb:', 'mysql:', 'postgres:', 'postgresql:', 'sqlite:'];

/** Oldest supported server per dialect. */
export const MINIMUM_VERSIONS = { mariadb: [11, 4], mysql: [8, 4], postgres: [15, 0], sqlite: [3, 35] };

const NAMES = { mariadb: 'MariaDB', mysql: 'MySQL', postgres: 'PostgreSQL', sqlite: 'SQLite' };

/** Throws when the server is older than the dialect's minimum version. */
export function checkServerVersion(dialect, versionText) {
  const found = parseVersion(versionText);
  const [major, minor] = MINIMUM_VERSIONS[dialect];
  if (found[0] < major || (found[0] === major && found[1] < minor)) {
    const shown = dialect === 'postgres' ? String(found[0]) : `${found[0]}.${found[1]}`;
    const wanted = dialect === 'postgres' ? String(major) : `${major}.${minor}`;
    throw new Error(`${NAMES[dialect]} ${shown} is too old: the license server needs ${NAMES[dialect]} ${wanted} or newer`);
  }
}

/**
 * Connects to the database the URL names: mariadb://, mysql://, postgres://, postgresql:// or sqlite:.
 * @param {string} url
 * @param {{ connectionLimit?: number }} [options]
 * @returns {Promise<Database>}
 */
export async function createDatabase(url, options = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`database URL is not a URL; it must start with one of ${SUPPORTED_SCHEMES.map((s) => `${s}//`).join(', ')}`);
  }
  let driver;
  switch (u.protocol) {
    case 'mariadb:':
    case 'mysql:': {
      const { createMariaDbDriver } = await import('./drivers/mariadb.js');
      driver = await createMariaDbDriver(u, options);
      break;
    }
    case 'postgres:':
    case 'postgresql:': {
      const { createPostgresDriver } = await import('./drivers/postgres.js');
      driver = await createPostgresDriver(u, options);
      break;
    }
    case 'sqlite:': {
      const { createSqliteDriver } = await import('./drivers/sqlite.js');
      driver = await createSqliteDriver(u, options);
      break;
    }
    default:
      throw new Error(`unsupported database URL scheme ${u.protocol}//; use one of ${SUPPORTED_SCHEMES.map((s) => `${s}//`).join(', ')}`);
  }
  try {
    checkServerVersion(driver.dialect, driver.serverVersion);
  } catch (error) {
    await driver.close().catch(() => {});
    throw error;
  }
  return { ...driver, end: driver.close };
}

/**
 * @deprecated Use createDatabase. Kept as an alias; it now resolves to the driver, not a mariadb Pool.
 * @param {string} url
 * @param {{ connectionLimit?: number }} [options]
 */
export const createPool = (url, options) => createDatabase(url, options);

/**
 * Runs `fn` inside a transaction and commits, or rolls back on error.
 * @template T
 * @param {Database} db
 * @param {(tx: Queryable) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function transaction(db, fn) {
  return db.transaction(fn);
}

const MIGRATIONS_TABLE = {
  mariadb: `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INT NOT NULL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB`,
  postgres: `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INT NOT NULL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      applied_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
    )`,
  sqlite: `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER NOT NULL PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
    )`,
};
MIGRATIONS_TABLE.mysql = MIGRATIONS_TABLE.mariadb;

/** The statements of one migration for one dialect (`mysql` falls back to `mariadb`). */
export function statementsFor(migration, dialect) {
  const s = migration.statements;
  const list = s[dialect] ?? (dialect === 'mysql' ? s.mariadb : undefined);
  if (!list) throw new Error(`migration ${migration.version} (${migration.name}) has no statements for ${dialect}`);
  return list;
}

/**
 * Applies pending migrations. Safe to run concurrently: the driver's migration lock serializes runners.
 * @param {Database} db
 * @param {{ log?: (msg: string) => void, until?: number }} [options]  `until`: stop after this version (for tests)
 * @returns {Promise<number[]>} versions applied
 */
export async function migrate(db, { log = () => {}, until = Infinity } = {}) {
  return db.migrationLock(async (conn) => {
    await conn.query(MIGRATIONS_TABLE[conn.dialect]);
    const rows = await conn.query('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((r) => Number(r.version)));
    const applied = [];
    for (const migration of MIGRATIONS) {
      if (done.has(migration.version)) continue;
      if (migration.version > until) break;
      await conn.atomic(async (q) => {
        for (const statement of statementsFor(migration, conn.dialect)) {
          if (typeof statement === 'function') await statement(q);
          else await q.query(statement);
        }
        await q.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [migration.version, migration.name]);
      });
      log(`applied migration ${migration.version}: ${migration.name}`);
      applied.push(migration.version);
    }
    return applied;
  });
}

/** True when no customer exists yet (used by the sandbox to decide whether to seed). */
export async function isEmpty(db) {
  const [row] = await db.query('SELECT COUNT(*) AS n FROM customers');
  return Number(row.n) === 0;
}
