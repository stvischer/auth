// Uniform rows (design D3). Drivers return the same JavaScript types for the same column, whatever
// the database stores: timestamps as Date (UTC), JSON columns as objects, booleans as boolean.
// Integers, including BIGINT and COUNT(*), are already numbers from every driver.
// The lists go by column name: one source, checked against the MariaDB schema by a unit test.

/** DATETIME(3) / timestamptz(3) / TEXT 'YYYY-MM-DD HH:MM:SS.mmm' (UTC). */
export const TIMESTAMP_COLUMNS = new Set([
  'applied_at',
  'auth_time',
  'consumed_at',
  'created_at',
  'delivered_at',
  'effective_at',
  'ended_at',
  'expires_at',
  'failed_at',
  'first_contact_at',
  'first_login_at',
  'last_contact_at',
  'latest_login_at',
  'next_attempt_at',
  'occurred_at',
  'received_at',
  'revoked_at',
  'started_at',
  'updated_at',
]);

/** JSON / jsonb / TEXT holding JSON. */
export const JSON_COLUMNS = new Set(['payload', 'post_logout_redirect_uris', 'redirect_uris']);

/** BOOLEAN (TINYINT(1) on MariaDB/MySQL, INTEGER on SQLite). */
export const BOOLEAN_COLUMNS = new Set(['blocked', 'disabled', 'offline_login']);

/** 'YYYY-MM-DD HH:MM:SS[.fff]' read as UTC. */
export function parseUtcDatetime(text) {
  return new Date(`${text.replace(' ', 'T')}Z`);
}

/** Normalizes one row in place and returns it. Values that already have the right type are kept. */
export function normalizeRow(row) {
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    if (TIMESTAMP_COLUMNS.has(key)) {
      if (typeof value === 'string') row[key] = parseUtcDatetime(value);
    } else if (JSON_COLUMNS.has(key)) {
      if (typeof value === 'string') row[key] = JSON.parse(value);
    } else if (BOOLEAN_COLUMNS.has(key)) {
      if (typeof value !== 'boolean') row[key] = Boolean(Number(value));
    }
  }
  return row;
}
