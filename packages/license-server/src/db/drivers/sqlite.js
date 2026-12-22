// SQLite through the built-in node:sqlite (design D5, D7), for one license server instance.
//
// node:sqlite is synchronous and works on one connection. Asynchronous transactions on that one
// connection would interleave, so every access goes through one queue: an open transaction holds
// it until COMMIT, and queries outside a transaction wait. Code running inside a transaction (in
// its async context) uses the transaction directly, including calls that go through the database
// object instead of the transaction object.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { queryable } from '../sql.js';
import { toUtcDatetime } from './mariadb.js';

const READS = /^\s*(SELECT|WITH|PRAGMA|VALUES|EXPLAIN)\b|\bRETURNING\b/i;

function toParam(v) {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return toUtcDatetime(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

/** sqlite:/abs/file.db, sqlite:relative/file.db (from the working directory) or sqlite::memory: */
export function sqliteFile(url) {
  if (url.host) throw new Error(`SQLite URL must be sqlite:/absolute/path.db, sqlite:relative/path.db or sqlite::memory: (got ${url.href})`);
  const file = decodeURIComponent(url.pathname);
  if (!file) throw new Error('SQLite URL names no file');
  return file === ':memory:' ? file : path.resolve(file);
}

/**
 * @param {URL} url
 * @param {{ busyTimeoutMs?: number, connectionLimit?: number }} [options]  connectionLimit is ignored: SQLite uses one connection
 */
export async function createSqliteDriver(url, { busyTimeoutMs = 5000 } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const file = sqliteFile(url);
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  db.exec('PRAGMA foreign_keys = ON');

  /** @type {Map<string, import('node:sqlite').StatementSync>} */
  const statements = new Map();
  function run(sql, params) {
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      if (statements.size > 500) statements.clear();
      statements.set(sql, stmt);
    }
    const values = params.map(toParam);
    const reads = typeof stmt.columns === 'function' ? stmt.columns().length > 0 : READS.test(sql);
    if (reads) return stmt.all(...values).map((row) => ({ ...row }));
    const r = stmt.run(...values);
    return { affectedRows: Number(r.changes), insertId: Number(r.lastInsertRowid) };
  }

  // The queue: each holder runs after the previous one has finished.
  let tail = Promise.resolve();
  function exclusive(fn) {
    const result = tail.then(() => fn());
    tail = result.catch(() => {});
    return result;
  }
  /** @type {AsyncLocalStorage<{ open: boolean }>} */
  const context = new AsyncLocalStorage();
  const inside = () => context.getStore()?.open === true;

  const q = queryable('sqlite', async (sql, params) => (inside() ? run(sql, params) : exclusive(() => run(sql, params))));

  /** Holds the queue for `fn`, inside a fresh context, with BEGIN/COMMIT around it if `begin` is given. */
  function hold(begin, fn) {
    return exclusive(async () => {
      const store = { open: true };
      return context.run(store, async () => {
        if (begin) db.exec(begin);
        try {
          const result = await fn();
          if (begin) db.exec('COMMIT');
          return result;
        } catch (error) {
          if (begin && db.isTransaction !== false) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // already rolled back by SQLite
            }
          }
          throw error;
        } finally {
          store.open = false;
        }
      });
    });
  }

  const [{ v: version }] = /** @type {{ v: string }[]} */ (run('SELECT sqlite_version() AS v', []));
  let closed = false;

  return {
    ...q,
    serverVersion: String(version),

    async transaction(fn) {
      if (inside()) return fn(q); // already in this context's transaction: join it
      return hold('BEGIN IMMEDIATE', () => fn(q));
    },

    async migrationLock(fn) {
      return hold(null, () =>
        fn({
          ...q,
          atomic: async (f) => {
            db.exec('BEGIN EXCLUSIVE');
            try {
              const result = await f(q);
              db.exec('COMMIT');
              return result;
            } catch (error) {
              try {
                db.exec('ROLLBACK');
              } catch {
                // nothing to roll back
              }
              throw error;
            }
          },
        }),
      );
    },

    async ping() {
      await q.query('SELECT 1');
    },

    async close() {
      if (closed) return;
      closed = true;
      await exclusive(() => {
        statements.clear();
        db.close();
      });
    },
  };
}
