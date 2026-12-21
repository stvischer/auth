// License lease (design D11.1): fetched while online, signature-checked, persisted, and the gate
// for every offline operation.
import { jwtVerify } from 'jose';
import { TOKEN_TYPES } from './protocol.js';

const FILE = 'lease.json';

/**
 * @param {{
 *   options: ReturnType<typeof import('./config.js').resolveOptions>,
 *   central: ReturnType<typeof import('./central.js').createCentralClient>,
 *   state: ReturnType<typeof import('./state.js').createStateDir>,
 *   log: Function,
 * }} deps
 */
export function createLeaseManager({ options, central, state, log }) {
  const { issuer, clientId, serverId, leewaySeconds } = options;
  /** @type {{ jwt: string, claims: Record<string, any> } | null} */
  let lease = null;
  let lastFetch = null;
  let lastError = null;

  async function verify(jwt) {
    // Expiry is checked at use time (valid()), so a stored lease still loads after it ran out.
    const { payload } = await jwtVerify(jwt, central.getKey, {
      issuer,
      audience: clientId,
      typ: TOKEN_TYPES.LEASE,
      currentDate: new Date(0),
    });
    if (payload.srv !== serverId) throw new Error('lease was issued to another server');
    // A lease from the future means the clock was tampered with or skewed (design Risks).
    if (typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + leewaySeconds) {
      throw new Error('lease iat is in the future');
    }
    return payload;
  }

  return {
    /** Loads the persisted lease; ignores it if it no longer verifies. */
    async load() {
      const stored = await state.readJson(FILE);
      if (!stored?.jwt) return;
      try {
        lease = { jwt: stored.jwt, claims: await verify(stored.jwt) };
      } catch (error) {
        log('stored lease ignored:', error.message);
      }
    },

    async fetch() {
      try {
        const { lease: jwt } = await central.lease();
        const claims = await verify(jwt);
        lease = { jwt, claims };
        lastFetch = new Date();
        lastError = null;
        await state.writeJson(FILE, { jwt });
        return claims;
      } catch (error) {
        lastError = error.message;
        throw error;
      }
    },

    /** True when offline operation is allowed: a verified, unexpired lease with status active. */
    valid(now = Date.now()) {
      return Boolean(lease && lease.claims.status === 'active' && lease.claims.exp * 1000 > now);
    },

    get claims() {
      return lease?.claims ?? null;
    },

    status() {
      const c = lease?.claims;
      return {
        status: c?.status ?? null,
        expiresAt: c ? new Date(c.exp * 1000).toISOString() : null,
        maxSessions: c?.max_sessions ?? null,
        valid: this.valid(),
        lastFetch: lastFetch?.toISOString() ?? null,
        lastError,
      };
    },
  };
}
