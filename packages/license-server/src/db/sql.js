// Pieces every driver shares: the dialect-specific SQL helpers (design D1, D4, D5), the query
// wrapper that expands arrays and normalizes rows, and the retry of deadlocked transactions.
import { normalizeRow } from './columns.js';
import { expandArrays } from './params.js';

/** @typedef {'mariadb' | 'mysql' | 'postgres' | 'sqlite'} Dialect */

/**
 * The few statements that differ between dialects. Everything else is written once, in portable SQL.
 * @param {Dialect} dialect
 */
export function sqlHelpers(dialect) {
  const mysqlFamily = dialect === 'mariadb' || dialect === 'mysql';
  const insert = (table, cols) => `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  return {
    /**
     * INSERT that updates `update` columns with the new values when a row with the same `keys` exists.
     * @param {string} table
     * @param {string[]} cols
     * @param {string[]} keys
     * @param {string[]} [update] defaults to every column that is not a key
     */
    upsert(table, cols, keys, update = cols.filter((c) => !keys.includes(c))) {
      if (dialect === 'mariadb') return `${insert(table, cols)} ON DUPLICATE KEY UPDATE ${update.map((c) => `${c} = VALUES(${c})`).join(', ')}`;
      // MySQL 8.0.20+ deprecates VALUES() here; the row alias replaces it.
      if (dialect === 'mysql') return `${insert(table, cols)} AS new ON DUPLICATE KEY UPDATE ${update.map((c) => `${c} = new.${c}`).join(', ')}`;
      return `${insert(table, cols)} ON CONFLICT (${keys.join(', ')}) DO UPDATE SET ${update.map((c) => `${c} = excluded.${c}`).join(', ')}`;
    },

    /** INSERT that silently does nothing when the row would violate a unique key. */
    insertIgnore(table, cols) {
      return mysqlFamily ? insert(table, cols).replace(/^INSERT INTO/, 'INSERT IGNORE INTO') : `${insert(table, cols)} ON CONFLICT DO NOTHING`;
    },

    /** Row lock suffix for a SELECT. Empty on SQLite, where a transaction already holds the write lock. */
    forUpdate({ skipLocked = false } = {}) {
      if (dialect === 'sqlite') return '';
      return skipLocked ? ' FOR UPDATE SKIP LOCKED' : ' FOR UPDATE';
    },

    /** DELETE of at most `limit` rows matching `where` (which may contain placeholders). */
    deleteLimited(table, where, limit) {
      const n = Math.trunc(Number(limit));
      if (mysqlFamily) return `DELETE FROM ${table} WHERE ${where} LIMIT ${n}`;
      const rowId = dialect === 'postgres' ? 'ctid' : 'rowid';
      return `DELETE FROM ${table} WHERE ${rowId} IN (SELECT ${rowId} FROM ${table} WHERE ${where} LIMIT ${n})`;
    },
  };
}

/**
 * @typedef {{ affectedRows: number, insertId?: number }} WriteResult
 * @typedef {{
 *   dialect: Dialect,
 *   sql: ReturnType<typeof sqlHelpers>,
 *   query(sql: string, params?: unknown[]): Promise<any>,
 * }} Queryable
 */

/**
 * Builds a Queryable from a driver's raw runner. `run` gets SQL with arrays already expanded and
 * returns rows (an array) or a WriteResult.
 * @param {Dialect} dialect
 * @param {(sql: string, params: unknown[]) => Promise<object[] | WriteResult>} run
 * @returns {Queryable}
 */
export function queryable(dialect, run, sql = sqlHelpers(dialect)) {
  return {
    dialect,
    sql,
    async query(text, params) {
      const expanded = expandArrays(text, params ?? []);
      const result = await run(expanded.sql, expanded.params);
      if (Array.isArray(result)) for (const row of result) normalizeRow(row);
      return result;
    },
  };
}

/**
 * Runs `attempt` again (up to `times` in all) when it fails with a deadlock or serialization error.
 * @template T
 * @param {() => Promise<T>} attempt
 * @param {(error: any) => boolean} retryable
 */
export async function retrying(attempt, retryable, times = 3) {
  for (let i = 1; ; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= times || !retryable(error)) throw error;
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * i));
    }
  }
}

/** Parses '11.4.5-MariaDB-…', '8.4.3', '150004' (server_version_num) or '3.45.1' into [major, minor]. */
export function parseVersion(text) {
  const s = String(text);
  if (/^\d{5,6}$/.test(s)) return [Math.floor(Number(s) / 10000), Number(s) % 10000];
  const m = /^(\d+)\.(\d+)/.exec(s);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}
