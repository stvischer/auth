// Data access for customers, licenses, clients, accounts, servers, links and sessions.
// Every function takes a pool or a connection, so callers decide the transaction scope.
import { randomUUID } from 'node:crypto';

/** @typedef {import('./db/index.js').Queryable} Queryable */

const json = (v) => JSON.stringify(v);

// ---------- customers, licenses, clients ----------

export async function upsertCustomer(db, { id, name, offlineLogin = false }) {
  await db.query(db.sql.upsert('customers', ['id', 'name', 'offline_login'], ['id']), [id, name, offlineLogin]);
}

// Seeding again must not undo the admin CLI: on an existing row it updates only the fields that no CLI
// command manages (customer name, max_sessions). offline_login (`customer offline-login`), status
// (`license suspend|resume`), expires_at (`license expire`) and lease_grace_seconds (`license grace`)
// are set when the row is created and left alone afterwards.
export async function seedCustomer(db, { id, name, offlineLogin = false }) {
  await db.query(db.sql.upsert('customers', ['id', 'name', 'offline_login'], ['id'], ['name']), [id, name, offlineLogin]);
}

export async function seedLicense(db, { id, customerId, status = 'active', expiresAt = null, maxSessions = 1, leaseGraceSeconds }) {
  await db.query(
    db.sql.upsert(
      'licenses',
      ['id', 'customer_id', 'status', 'expires_at', 'max_sessions', 'lease_grace_seconds', 'updated_at'],
      ['id'],
      ['max_sessions', 'updated_at'],
    ),
    [id, customerId, status, expiresAt, maxSessions, leaseGraceSeconds, new Date()],
  );
}

export async function upsertLicense(db, { id, customerId, status = 'active', expiresAt = null, maxSessions = 1, leaseGraceSeconds }) {
  await db.query(
    db.sql.upsert(
      'licenses',
      ['id', 'customer_id', 'status', 'expires_at', 'max_sessions', 'lease_grace_seconds', 'updated_at'],
      ['id'],
      ['status', 'expires_at', 'max_sessions', 'lease_grace_seconds', 'updated_at'],
    ),
    [id, customerId, status, expiresAt, maxSessions, leaseGraceSeconds, new Date()],
  );
}

export async function upsertClient(db, c) {
  await db.query(
    db.sql.upsert(
      'oauth_clients',
      ['client_id', 'customer_id', 'client_secret', 'audience', 'redirect_uris', 'post_logout_redirect_uris', 'backchannel_logout_uri'],
      ['client_id'],
      ['client_secret', 'audience', 'redirect_uris', 'post_logout_redirect_uris', 'backchannel_logout_uri'],
    ),
    [c.clientId, c.customerId, c.clientSecret, c.audience, json(c.redirectUris ?? []), json(c.postLogoutRedirectUris ?? []), c.backchannelLogoutUri ?? null],
  );
}

const mapClient = (r) =>
  r && {
    clientId: r.client_id,
    customerId: r.customer_id,
    clientSecret: r.client_secret,
    audience: r.audience,
    redirectUris: r.redirect_uris,
    postLogoutRedirectUris: r.post_logout_redirect_uris,
    backchannelLogoutUri: r.backchannel_logout_uri,
    offlineLogin: Boolean(r.offline_login),
  };

export async function findClient(db, clientId) {
  const [row] = await db.query(`SELECT c.*, cu.offline_login FROM oauth_clients c JOIN customers cu ON cu.id = c.customer_id WHERE c.client_id = ?`, [
    clientId,
  ]);
  return mapClient(row);
}

export async function findClientByCustomer(db, customerId) {
  const [row] = await db.query(`SELECT c.*, cu.offline_login FROM oauth_clients c JOIN customers cu ON cu.id = c.customer_id WHERE c.customer_id = ?`, [
    customerId,
  ]);
  return mapClient(row);
}

const mapLicense = (r) =>
  r && {
    id: r.id,
    customerId: r.customer_id,
    status: r.status,
    expiresAt: r.expires_at,
    maxSessions: r.max_sessions,
    leaseGraceSeconds: r.lease_grace_seconds,
  };

export async function findLicenseByCustomer(db, customerId, { forUpdate = false } = {}) {
  const [row] = await db.query(`SELECT * FROM licenses WHERE customer_id = ?${forUpdate ? db.sql.forUpdate() : ''}`, [customerId]);
  return mapLicense(row);
}

export async function findLicense(db, id) {
  const [row] = await db.query('SELECT * FROM licenses WHERE id = ?', [id]);
  return mapLicense(row);
}

/** Why a license can't be used right now, or null when it can. */
export function licenseProblem(license, now = new Date()) {
  if (!license) return 'no license';
  if (license.status !== 'active') return `license ${license.status}`;
  if (license.expiresAt && license.expiresAt.getTime() <= now.getTime()) return 'license expired';
  return null;
}

export async function setLicenseStatus(db, customerId, status) {
  const result = await db.query('UPDATE licenses SET status = ?, updated_at = ? WHERE customer_id = ?', [status, new Date(), customerId]);
  return result.affectedRows > 0;
}

export async function setLicenseGrace(db, customerId, seconds) {
  const result = await db.query('UPDATE licenses SET lease_grace_seconds = ?, updated_at = ? WHERE customer_id = ?', [seconds, new Date(), customerId]);
  return result.affectedRows > 0;
}

export async function setLicenseExpiry(db, customerId, expiresAt) {
  const result = await db.query('UPDATE licenses SET expires_at = ?, updated_at = ? WHERE customer_id = ?', [expiresAt, new Date(), customerId]);
  return result.affectedRows > 0;
}

export async function setCustomerOfflineLogin(db, customerId, enabled) {
  await db.query('UPDATE customers SET offline_login = ? WHERE id = ?', [enabled, customerId]);
}

// ---------- accounts ----------

/** Next value of the global account sync counter. Call inside a transaction. */
async function nextSyncVersion(conn) {
  await conn.query("UPDATE counters SET value = value + 1 WHERE name = 'account_sync'");
  const [row] = await conn.query("SELECT value FROM counters WHERE name = 'account_sync'");
  return Number(row.value);
}

export async function currentSyncVersion(db) {
  const [row] = await db.query("SELECT value FROM counters WHERE name = 'account_sync'");
  return Number(row.value);
}

const mapAccount = (r) =>
  r && {
    id: r.id,
    customerId: r.customer_id,
    email: r.email,
    name: r.name,
    passwordHash: r.password_hash,
    credentialsVersion: r.credentials_version,
    disabled: Boolean(r.disabled),
    syncVersion: Number(r.sync_version),
  };

/** Creates an account, or updates name/password of an existing one. Needs a connection in a transaction. */
export async function upsertAccount(conn, { customerId, email, name = '', passwordHash }) {
  const existing = await findAccountByEmail(conn, email);
  const version = await nextSyncVersion(conn);
  if (!existing) {
    const id = randomUUID();
    await conn.query('INSERT INTO accounts (id, customer_id, email, name, password_hash, sync_version) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      customerId,
      email.toLowerCase(),
      name,
      passwordHash,
      version,
    ]);
    return { id, created: true };
  }
  if (existing.customerId !== customerId) throw new Error(`account ${email} belongs to customer ${existing.customerId}`);
  await conn.query(
    'UPDATE accounts SET name = ?, password_hash = ?, credentials_version = credentials_version + 1, sync_version = ?, updated_at = ? WHERE id = ?',
    [name, passwordHash, version, new Date(), existing.id],
  );
  return { id: existing.id, created: false };
}

export async function setPassword(conn, accountId, passwordHash) {
  const version = await nextSyncVersion(conn);
  await conn.query('UPDATE accounts SET password_hash = ?, credentials_version = credentials_version + 1, sync_version = ?, updated_at = ? WHERE id = ?', [
    passwordHash,
    version,
    new Date(),
    accountId,
  ]);
}

export async function setAccountDisabled(conn, accountId, disabled) {
  const version = await nextSyncVersion(conn);
  await conn.query('UPDATE accounts SET disabled = ?, sync_version = ?, updated_at = ? WHERE id = ?', [disabled, version, new Date(), accountId]);
}

export async function findAccountByEmail(db, email) {
  const [row] = await db.query('SELECT * FROM accounts WHERE email = ?', [String(email).toLowerCase()]);
  return mapAccount(row);
}

export async function findAccount(db, id, { forUpdate = false } = {}) {
  const [row] = await db.query(`SELECT * FROM accounts WHERE id = ?${forUpdate ? db.sql.forUpdate() : ''}`, [id]);
  return mapAccount(row);
}

/** Accounts linked to a server that changed after `since` (account sync, design D11.3). */
export async function accountsChangedSince(db, serverId, since) {
  const rows = await db.query(
    `SELECT a.* FROM accounts a JOIN server_account_links l ON l.account_id = a.id
     WHERE l.server_id = ? AND a.sync_version > ? ORDER BY a.sync_version`,
    [serverId, since],
  );
  return rows.map(mapAccount);
}

// ---------- customer servers and links ----------

const mapServer = (r) =>
  r && {
    id: r.id,
    customerId: r.customer_id,
    blocked: Boolean(r.blocked),
    firstContactAt: r.first_contact_at,
    lastContactAt: r.last_contact_at,
    lastDriftMs: r.last_drift_ms,
  };

export async function findServer(db, id) {
  const [row] = await db.query('SELECT * FROM customer_servers WHERE id = ?', [id]);
  return mapServer(row);
}

export async function listServers(db, customerId) {
  const rows = customerId
    ? await db.query('SELECT * FROM customer_servers WHERE customer_id = ? ORDER BY first_contact_at', [customerId])
    : await db.query('SELECT * FROM customer_servers ORDER BY customer_id, first_contact_at');
  return rows.map(mapServer);
}

/**
 * Registers a server UUID on first use, or records contact. Returns the server and whether it is new.
 * Rejection decisions (blocked, other customer) are the caller's.
 */
export async function touchServer(db, { id, customerId, driftMs = null }) {
  const now = new Date();
  // Insert-or-ignore, then a conditional update (design D4): the same on every database, and two
  // first contacts at once still insert exactly one row.
  const inserted = await db.query(db.sql.insertIgnore('customer_servers', ['id', 'customer_id', 'first_contact_at', 'last_contact_at', 'last_drift_ms']), [
    id,
    customerId,
    now,
    now,
    driftMs,
  ]);
  const created = inserted.affectedRows === 1;
  if (!created) {
    await db.query('UPDATE customer_servers SET last_contact_at = ?, last_drift_ms = ? WHERE id = ? AND customer_id = ? AND NOT blocked', [
      now,
      driftMs,
      id,
      customerId,
    ]);
  }
  return { server: await findServer(db, id), created };
}

export async function setServerBlocked(db, id, blocked) {
  const result = await db.query('UPDATE customer_servers SET blocked = ? WHERE id = ?', [blocked, id]);
  return result.affectedRows > 0;
}

export async function linkServerAccount(db, serverId, accountId, now = new Date()) {
  await db.query(
    db.sql.upsert('server_account_links', ['server_id', 'account_id', 'first_login_at', 'latest_login_at'], ['server_id', 'account_id'], ['latest_login_at']),
    [serverId, accountId, now, now],
  );
}

export async function findLink(db, serverId, accountId) {
  const [row] = await db.query('SELECT * FROM server_account_links WHERE server_id = ? AND account_id = ?', [serverId, accountId]);
  return row && { serverId: row.server_id, accountId: row.account_id, firstLoginAt: row.first_login_at, latestLoginAt: row.latest_login_at };
}

export async function recordOfflinePeriod(db, { serverId, customerId, startedAt, endedAt }) {
  await db.query('INSERT INTO offline_periods (server_id, customer_id, started_at, ended_at) VALUES (?, ?, ?, ?)', [serverId, customerId, startedAt, endedAt]);
}

export async function countOfflinePeriods(db, customerId, since) {
  const [row] = await db.query('SELECT COUNT(*) AS n FROM offline_periods WHERE customer_id = ? AND started_at >= ?', [customerId, since]);
  return Number(row.n);
}

// ---------- sessions ----------

const mapSession = (r) =>
  r && {
    id: r.id,
    accountId: r.account_id,
    customerId: r.customer_id,
    licenseId: r.license_id,
    clientId: r.client_id,
    serverId: r.server_id,
    grantId: r.grant_id,
    ofk: r.ofk,
    origin: r.origin,
    status: r.status,
    revokedReason: r.revoked_reason,
    authTime: r.auth_time,
    createdAt: r.created_at,
    revokedAt: r.revoked_at,
  };

export async function insertSession(db, s) {
  await db.query(
    `INSERT INTO sessions (id, account_id, customer_id, license_id, client_id, server_id, grant_id, ofk, origin, auth_time, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [s.id, s.accountId, s.customerId, s.licenseId, s.clientId, s.serverId, s.grantId ?? null, s.ofk ?? null, s.origin ?? 'central', s.authTime, s.createdAt],
  );
}

export async function setSessionGrant(db, sid, grantId) {
  await db.query('UPDATE sessions SET grant_id = ? WHERE id = ?', [grantId, sid]);
}

export async function findSession(db, sid) {
  const [row] = await db.query('SELECT * FROM sessions WHERE id = ?', [sid]);
  return mapSession(row);
}

export async function findSessionByGrant(db, grantId) {
  const [row] = await db.query('SELECT * FROM sessions WHERE grant_id = ?', [grantId]);
  return mapSession(row);
}

export async function activeSessionsForAccount(db, accountId) {
  const rows = await db.query("SELECT * FROM sessions WHERE account_id = ? AND status = 'active' ORDER BY created_at, id", [accountId]);
  return rows.map(mapSession);
}

export async function activeSessionsForLicense(db, licenseId) {
  const rows = await db.query("SELECT * FROM sessions WHERE license_id = ? AND status = 'active'", [licenseId]);
  return rows.map(mapSession);
}

/** Marks one session revoked. Returns false if it was already revoked. */
export async function markSessionRevoked(db, sid, reason, at = new Date()) {
  const result = await db.query("UPDATE sessions SET status = 'revoked', revoked_reason = ?, revoked_at = ? WHERE id = ? AND status = 'active'", [
    reason,
    at,
    sid,
  ]);
  return result.affectedRows > 0;
}

// ---------- outbox and offline journal ----------

export async function enqueue(db, type, payload) {
  await db.query('INSERT INTO outbox (type, payload) VALUES (?, ?)', [type, json(payload)]);
}

export async function insertOfflineEvent(db, e) {
  const result = await db.query(db.sql.insertIgnore('offline_events', ['server_id', 'customer_id', 'type', 'sub', 'sid', 'occurred_at', 'payload']), [
    e.serverId,
    e.customerId,
    e.type,
    e.sub,
    e.sid,
    e.occurredAt,
    json(e.payload),
  ]);
  return result.affectedRows > 0;
}

export async function offlineEventsForServer(db, serverId) {
  return db.query('SELECT * FROM offline_events WHERE server_id = ? ORDER BY occurred_at', [serverId]);
}
