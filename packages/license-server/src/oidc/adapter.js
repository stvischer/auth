// oidc-provider adapter over MariaDB (design D8): one table, one row per stored model entity,
// JSON payload, expires_at index. Clients are read from `oauth_clients` (seeded per customer).
import { PASSWORD_RELAY_GRANT } from '../protocol.js';
import { findClient } from '../repository.js';

const GRANTABLE = new Set(['AccessToken', 'AuthorizationCode', 'RefreshToken', 'DeviceCode', 'BackchannelAuthenticationRequest', 'Grant']);

/** oidc-provider metadata for a customer client: relay grant and refresh only (spec oidc-provider). */
export function clientMetadata(client) {
  return {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_types: [PASSWORD_RELAY_GRANT, 'refresh_token'],
    response_types: [],
    redirect_uris: [],
    token_endpoint_auth_method: 'client_secret_basic',
    id_token_signed_response_alg: 'ES256',
    customer_id: client.customerId,
    audience: client.audience,
  };
}

/**
 * @param {import('../db/index.js').Pool} pool
 * @returns {new (name: string) => object}
 */
export function createAdapterClass(pool) {
  return class MariaDbAdapter {
    constructor(name) {
      this.name = name;
    }

    async upsert(id, payload, expiresIn) {
      if (this.name === 'Client') throw new Error('clients are managed by the seeding CLI');
      const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
      await pool.query(
        `INSERT INTO oidc_payloads (model, id, payload, grant_id, uid, user_code, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE payload = VALUES(payload), grant_id = VALUES(grant_id), uid = VALUES(uid),
           user_code = VALUES(user_code), expires_at = VALUES(expires_at)`,
        [
          this.name,
          id,
          JSON.stringify(payload),
          GRANTABLE.has(this.name) ? (payload.grantId ?? null) : null,
          payload.uid ?? null,
          payload.userCode ?? null,
          expiresAt,
        ],
      );
    }

    async find(id) {
      if (this.name === 'Client') {
        const client = await findClient(pool, id);
        return client ? clientMetadata(client) : undefined;
      }
      return this.#findBy('id', id);
    }

    async findByUid(uid) {
      return this.#findBy('uid', uid);
    }

    async findByUserCode(userCode) {
      return this.#findBy('user_code', userCode);
    }

    async #findBy(column, value) {
      const [row] = await pool.query(
        `SELECT payload, consumed_at FROM oidc_payloads
         WHERE model = ? AND ${column} = ? AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP(3))`,
        [this.name, value],
      );
      if (!row) return undefined;
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      return row.consumed_at ? { ...payload, consumed: Math.floor(row.consumed_at.getTime() / 1000) } : payload;
    }

    async consume(id) {
      await pool.query('UPDATE oidc_payloads SET consumed_at = CURRENT_TIMESTAMP(3) WHERE model = ? AND id = ?', [this.name, id]);
    }

    async destroy(id) {
      await pool.query('DELETE FROM oidc_payloads WHERE model = ? AND id = ?', [this.name, id]);
    }

    async revokeByGrantId(grantId) {
      await pool.query('DELETE FROM oidc_payloads WHERE model = ? AND grant_id = ?', [this.name, grantId]);
    }
  };
}

/** Removes every token and the grant itself for the given grant ids (used inside session transactions). */
export async function revokeGrants(db, grantIds) {
  const ids = grantIds.filter(Boolean);
  if (ids.length === 0) return;
  await db.query(`DELETE FROM oidc_payloads WHERE grant_id IN (?) OR (model = 'Grant' AND id IN (?))`, [ids, ids]);
}

/** Cleanup job: MariaDB has no TTL, so expired rows are deleted periodically. */
export async function deleteExpired(pool) {
  const result = await pool.query('DELETE FROM oidc_payloads WHERE expires_at IS NOT NULL AND expires_at < CURRENT_TIMESTAMP(3) LIMIT 10000');
  return result.affectedRows;
}
