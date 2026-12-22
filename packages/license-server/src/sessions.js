// Single-session enforcement (design D5) and revocation, with a transactional outbox so
// `session.revoked` events leave the server only after the revocation has been committed.
import { randomBytes } from 'node:crypto';
import { transaction } from './db/index.js';
import { revokeGrants } from './oidc/adapter.js';
import * as repo from './repository.js';
import { REVOCATION_REASONS } from './protocol.js';

export const SESSION_REVOKED = 'session.revoked';

export const newSessionId = () => randomBytes(18).toString('base64url');

/**
 * @param {{ pool: import('./db/index.js').Pool, onCommitted?: () => void }} deps
 */
export function createSessionService({ pool, onCommitted = () => {} }) {
  /** Revokes sessions inside an open transaction and queues their events. */
  async function revokeInTx(conn, sessions, reason, at = new Date()) {
    const revoked = [];
    for (const s of sessions) {
      if (await repo.markSessionRevoked(conn, s.id, reason, at)) {
        revoked.push(s);
        await repo.enqueue(conn, SESSION_REVOKED, {
          sid: s.id,
          sub: s.accountId,
          reason,
          customerId: s.customerId,
          clientId: s.clientId,
          serverId: s.serverId,
          origin: s.origin,
          at: at.toISOString(),
        });
      }
    }
    await revokeGrants(
      conn,
      revoked.map((s) => s.grantId),
    );
    return revoked;
  }

  return {
    /**
     * The login transaction (design D5): lock the account row, revoke the oldest sessions beyond
     * `max_sessions`, create the new session and write the server–account link, all in one commit.
     * @returns {Promise<{ session: object, superseded: object[] }>}
     */
    async login({ account, license, clientId, serverId, grantId, ofk, now = new Date() }) {
      const result = await transaction(pool, async (conn) => {
        // Per-account row lock: concurrent logins of one account run one after the other.
        const locked = await repo.findAccount(conn, account.id, { forUpdate: true });
        if (!locked || locked.disabled) throw Object.assign(new Error('account disabled'), { code: 'account_disabled' });
        const active = await repo.activeSessionsForAccount(conn, account.id);
        const excess = active.length - (license.maxSessions - 1);
        const superseded = excess > 0 ? await revokeInTx(conn, active.slice(0, excess), REVOCATION_REASONS.SUPERSEDED, now) : [];
        const session = {
          id: newSessionId(),
          accountId: account.id,
          customerId: account.customerId,
          licenseId: license.id,
          clientId,
          serverId,
          grantId,
          ofk: ofk ?? null,
          origin: 'central',
          authTime: now,
          createdAt: now,
        };
        await repo.insertSession(conn, session);
        await repo.linkServerAccount(conn, serverId, account.id, now);
        return { session, superseded };
      });
      if (result.superseded.length) onCommitted();
      return result;
    },

    /** Revokes one session. Returns true if it was active. */
    async revoke(sid, reason) {
      const revoked = await transaction(pool, async (conn) => {
        const [row] = await conn.query(`SELECT * FROM sessions WHERE id = ?${conn.sql.forUpdate()}`, [sid]);
        if (!row) return [];
        return revokeInTx(conn, [await repo.findSession(conn, sid)], reason);
      });
      if (revoked.length) onCommitted();
      return revoked.length > 0;
    },

    /** Revokes every active session of a license (design D9, reason `license_invalid`). */
    async revokeLicense(licenseId, reason = REVOCATION_REASONS.LICENSE_INVALID) {
      const revoked = await transaction(pool, async (conn) => {
        await conn.query(`SELECT id FROM sessions WHERE license_id = ? AND status = 'active'${conn.sql.forUpdate()}`, [licenseId]);
        return revokeInTx(conn, await repo.activeSessionsForLicense(conn, licenseId), reason);
      });
      if (revoked.length) onCommitted();
      return revoked;
    },

    /** Revokes the given sessions of one account (journal reconciliation). */
    async revokeMany(sessions, reason) {
      const revoked = await transaction(pool, (conn) => revokeInTx(conn, sessions, reason));
      if (revoked.length) onCommitted();
      return revoked;
    },

    revokeInTx,
  };
}
