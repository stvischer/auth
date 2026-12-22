// Endpoints for customer servers besides the token endpoint: lease (D11.1), account sync (D11.3),
// offline journal (D11.5) and session logout. All need client credentials and X-Server-Id.
import { ERRORS, REVOCATION_REASONS } from './protocol.js';
import * as repo from './repository.js';

export class HttpError extends Error {
  constructor(status, error, description, headers = {}) {
    super(description ?? error);
    this.status = status;
    this.error = error;
    this.description = description;
    this.headers = headers;
  }
}

const EVENT_TYPES = new Set(['login', 'logout', 'revoke']);
const MAX_EVENTS = 5000;

/**
 * @param {{
 *   pool: import('./db/index.js').Pool,
 *   provider: import('oidc-provider').default,
 *   signer: Awaited<ReturnType<typeof import('./signer.js').createSigner>>,
 *   sessions: ReturnType<typeof import('./sessions.js').createSessionService>,
 *   options: ReturnType<typeof import('./config.js').resolveOptions>,
 *   metrics: ReturnType<typeof import('./metrics.js').createMetrics>,
 * }} deps
 */
export function createSyncHandlers({ pool, provider, signer, sessions, options, metrics }) {
  return {
    /** GET /sync/lease */
    async lease({ client, server, query }) {
      const requested = query.get('customer_id');
      if (requested && requested !== client.customerId) {
        throw new HttpError(403, ERRORS.SERVER_FORBIDDEN, 'a lease can only be issued for your own customer');
      }
      const license = await repo.findLicenseByCustomer(pool, client.customerId);
      if (!license) throw new HttpError(404, 'not_found', 'no license for this customer');
      const problem = repo.licenseProblem(license);
      // A non-active lease replaces the stored one, so offline operation stops right away.
      const status = problem ? (license.status === 'active' ? 'expired' : license.status) : 'active';
      const graceSeconds = license.leaseGraceSeconds ?? options.defaultLeaseGraceSeconds;
      const lease = await signer.lease({
        clientId: client.clientId,
        customerId: client.customerId,
        licenseId: license.id,
        serverId: server.id,
        status,
        maxSessions: license.maxSessions,
        accountsVersion: await repo.currentSyncVersion(pool),
        offlineLogin: client.offlineLogin,
        graceSeconds,
      });
      metrics.inc('leases_issued_total', { customer: client.customerId, status });
      return { lease, status, expires_in: graceSeconds };
    },

    /** GET /sync/accounts?since=<n> */
    async accounts({ client, server, query }) {
      if (!client.offlineLogin) throw new HttpError(403, 'offline_login_disabled', 'offline login is not enabled for this customer');
      const raw = query.get('since') ?? '0';
      if (!/^\d+$/.test(raw)) throw new HttpError(400, ERRORS.INVALID_REQUEST, 'since must be a non-negative integer');
      const since = Number(raw);
      const version = await repo.currentSyncVersion(pool);
      const changed = await repo.accountsChangedSince(pool, server.id, since);
      return {
        version: Math.max(version, ...changed.map((a) => a.syncVersion)),
        accounts: changed.map((a) => ({
          sub: a.id,
          email: a.email,
          name: a.name,
          disabled: a.disabled,
          credentials_version: a.credentialsVersion,
        })),
      };
    },

    /**
     * POST /sync/offline-events: store the journal, then "last login wins" across both worlds.
     * Body: { events: [...], offlineSince?: ISO, onlineAt?: ISO }
     */
    async offlineEvents({ client, server, body }) {
      const events = body?.events;
      if (!Array.isArray(events) || events.length > MAX_EVENTS) {
        throw new HttpError(400, ERRORS.INVALID_REQUEST, `events must be an array of at most ${MAX_EVENTS} entries`);
      }
      let accepted = 0;
      const revokeOffline = new Set();
      const latestOfflineLogin = new Map(); // sub -> { at, sid }
      for (const e of events) {
        const at = new Date(e?.at);
        if (!EVENT_TYPES.has(e?.type) || typeof e.sub !== 'string' || typeof e.sid !== 'string' || Number.isNaN(at.getTime())) {
          throw new HttpError(400, ERRORS.INVALID_REQUEST, 'each event needs type (login|logout|revoke), sub, sid and at');
        }
        const account = await repo.findAccount(pool, e.sub);
        // Only accounts of this customer: a journal can't touch other customers' sessions.
        if (!account || account.customerId !== client.customerId) continue;
        const stored = await repo.insertOfflineEvent(pool, {
          serverId: server.id,
          customerId: client.customerId,
          type: e.type,
          sub: e.sub,
          sid: e.sid,
          occurredAt: at,
          payload: e,
        });
        if (stored) accepted += 1;
        if (e.type === 'login') {
          const prev = latestOfflineLogin.get(e.sub);
          if (!prev || prev.at < at) latestOfflineLogin.set(e.sub, { at, sid: e.sid });
        }
      }

      for (const [sub, offline] of latestOfflineLogin) {
        const central = await repo.activeSessionsForAccount(pool, sub);
        const older = central.filter((s) => s.createdAt < offline.at);
        if (older.length) await sessions.revokeMany(older, REVOCATION_REASONS.SUPERSEDED);
        // A central login newer than the offline one wins: the offline session must end.
        if (central.some((s) => s.createdAt > offline.at)) revokeOffline.add(offline.sid);
      }

      if (body.offlineSince && body.onlineAt) {
        const startedAt = new Date(body.offlineSince);
        const endedAt = new Date(body.onlineAt);
        if (!Number.isNaN(startedAt.getTime()) && !Number.isNaN(endedAt.getTime()) && endedAt >= startedAt) {
          await repo.recordOfflinePeriod(pool, { serverId: server.id, customerId: client.customerId, startedAt, endedAt });
          const seconds = (endedAt.getTime() - startedAt.getTime()) / 1000;
          metrics.inc('offline_periods_total', { customer: client.customerId });
          metrics.observe('offline_period_seconds', seconds, { customer: client.customerId });
          const { longSeconds, repeatedCount, repeatedWindowSeconds } = options.offlineAlerts;
          if (seconds >= longSeconds) {
            options.onAlert({ type: 'long_offline_period', customerId: client.customerId, serverId: server.id, seconds });
          }
          const recent = await repo.countOfflinePeriods(pool, client.customerId, new Date(Date.now() - repeatedWindowSeconds * 1000));
          if (recent >= repeatedCount) {
            options.onAlert({ type: 'repeated_offline_periods', customerId: client.customerId, count: recent, windowSeconds: repeatedWindowSeconds });
          }
        }
      }
      metrics.inc('offline_events_total', { customer: client.customerId }, accepted);
      return { accepted, revokeOffline: [...revokeOffline] };
    },

    /** POST /session/logout: { refresh_token } or { sid } */
    async logout({ client, body }) {
      let sid = typeof body?.sid === 'string' ? body.sid : undefined;
      if (typeof body?.refresh_token === 'string') {
        const rt = await provider.RefreshToken.find(body.refresh_token, { ignoreExpiration: true });
        if (rt && rt.clientId === client.clientId) sid = rt.sid;
      }
      if (!sid) return { revoked: false };
      const session = await repo.findSession(pool, sid);
      if (!session || session.customerId !== client.customerId) return { revoked: false };
      return { revoked: await sessions.revoke(sid, REVOCATION_REASONS.LOGOUT) };
    },
  };
}
