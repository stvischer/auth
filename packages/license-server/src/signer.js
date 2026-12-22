// Signs the license server's own JWTs (logout tokens, leases) with the current signing key.
import { randomUUID } from 'node:crypto';
import { SignJWT, importJWK } from 'jose';
import { BACKCHANNEL_LOGOUT_EVENT, TOKEN_TYPES } from './protocol.js';

/**
 * @param {{ issuer: string, signingJwk: Record<string, string> }} options
 */
export async function createSigner({ issuer, signingJwk }) {
  const key = await importJWK(signingJwk, 'ES256');
  const kid = signingJwk.kid;

  const sign = (payload, typ, ttlSeconds, audience) =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: 'ES256', typ, kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(key);

  return {
    /** OIDC Back-Channel Logout token, with our `reason` claim (docs/protocol.md section 4). */
    logoutToken({ clientId, sub, sid, reason }) {
      return sign({ sub, sid, reason, events: { [BACKCHANNEL_LOGOUT_EVENT]: {} } }, TOKEN_TYPES.LOGOUT, 120, clientId);
    },
    /** License lease (design D11.1). */
    lease({ clientId, customerId, licenseId, serverId, status, maxSessions, accountsVersion, offlineLogin, graceSeconds }) {
      return sign(
        {
          customer_id: customerId,
          license_id: licenseId,
          srv: serverId,
          status,
          max_sessions: maxSessions,
          accounts_version: accountsVersion,
          offline_login: Boolean(offlineLogin),
        },
        TOKEN_TYPES.LEASE,
        graceSeconds,
        clientId,
      );
    },
  };
}
