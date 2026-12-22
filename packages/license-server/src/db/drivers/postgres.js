// PostgreSQL (design D5, D7). `pg` is an optional peer dependency, loaded only for postgres:// URLs.
import { numberPlaceholders } from '../params.js';
import { queryable, retrying } from '../sql.js';

const INT8 = 20;

// serialization_failure, deadlock_detected.
const retryable = (error) => error?.code === '40001' || error?.code === '40P01';

/** Fixed key of the advisory lock that serializes migration runners. */
const MIGRATION_LOCK_KEY = 7_412_830;

async function loadPg() {
  try {
    return (await import('pg')).default;
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') {
      throw new Error('PostgreSQL needs the "pg" package, which is not installed: run npm install pg', { cause: error });
    }
    throw error;
  }
}

/**
 * @param {URL} url  postgres:// or postgresql://
 * @param {{ connectionLimit?: number }} [options]
 */
export async function createPostgresDriver(url, { connectionLimit = 10 } = {}) {
  const pg = await loadPg();
  // Timestamps are timestamptz, so the session zone only affects text output; UTC keeps it
  // predictable. It goes into the startup options, next to any the URL sets (e.g. search_path).
  const connection = new URL(url);
  const startup = [connection.searchParams.get('options'), '-c TimeZone=UTC'].filter(Boolean).join(' ');
  connection.searchParams.delete('options');
  const pool = new pg.Pool({
    connectionString: connection.href,
    options: startup,
    max: connectionLimit,
    // BIGINT and COUNT(*) as numbers, like the other drivers; everything else keeps pg's parsers
    // (timestamptz → Date, jsonb → object, boolean → boolean).
    types: {
      getTypeParser(oid, format) {
        if (oid === INT8) return (value) => (value === null ? null : Number(value));
        return pg.types.getTypeParser(oid, format);
      },
    },
  });
  // An idle client that loses its connection must not crash the process.
  pool.on('error', () => {});

  const run = async (target, sql, params) => {
    const result = await target.query(
      numberPlaceholders(sql),
      params.map((v) => (v === undefined ? null : v)),
    );
    if (result.fields?.length) return result.rows;
    return { affectedRows: Number(result.rowCount ?? 0) };
  };
  const over = (target) => queryable('postgres', (sql, params) => run(target, sql, params));

  let version;
  try {
    const { rows } = await pool.query('SHOW server_version_num');
    version = String(rows[0].server_version_num);
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }

  /** Runs `fn` on one client between BEGIN and COMMIT. */
  async function inTransaction(client, fn) {
    await client.query('BEGIN');
    try {
      const result = await fn(over(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  return {
    ...over(pool),
    serverVersion: version,

    async transaction(fn) {
      return retrying(async () => {
        const client = await pool.connect();
        try {
          return await inTransaction(client, fn);
        } finally {
          client.release();
        }
      }, retryable);
    },

    /** DDL is transactional on PostgreSQL: each migration is atomic. */
    async migrationLock(fn) {
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
        return await fn({ ...over(client), atomic: (f) => inTransaction(client, f) });
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
        client.release();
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
