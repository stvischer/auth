// Customer server UUIDs (design D13): required on every call, registered on first use for the
// customer that owns the client credentials, refused when blocked or owned by another customer.
import { ERRORS, SERVER_ID_HEADER, SERVER_TIME_HEADER } from './protocol.js';
import * as repo from './repository.js';

const DRIFT_ALERT_EVERY_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ServerIdentityError extends Error {
  /** @param {number} status @param {string} error @param {string} description */
  constructor(status, error, description) {
    super(description);
    this.status = status;
    this.error = error;
    this.description = description;
  }
}

/** Reads and validates the header. Throws `400 invalid_request` when missing or malformed. */
export function readServerId(headers) {
  const raw = headers[SERVER_ID_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) throw new ServerIdentityError(400, ERRORS.INVALID_REQUEST, 'X-Server-Id header is required');
  if (!UUID.test(value)) throw new ServerIdentityError(400, ERRORS.INVALID_REQUEST, 'X-Server-Id must be a UUID');
  return value.toLowerCase();
}

/**
 * @param {{ pool: import('./db/index.js').Pool, clockDriftAlertMs: number, onAlert: (a: object) => void, metrics: any, log: Function }} deps
 */
export function createServerIdentity({ pool, clockDriftAlertMs, onAlert, metrics, log }) {
  /** server id -> time of the last drift alert, so a skewed server doesn't alert on every call */
  const lastDriftAlert = new Map();
  return {
    /**
     * Registers or touches the server for the authenticated client's customer.
     * @param {Record<string, string | string[] | undefined>} headers
     * @param {{ customerId: string }} client
     * @returns {Promise<{ id: string, customerId: string }>}
     */
    async check(headers, client) {
      const id = readServerId(headers);
      const rawTime = headers[SERVER_TIME_HEADER];
      const serverTime = Number(Array.isArray(rawTime) ? rawTime[0] : rawTime);
      const driftMs = Number.isFinite(serverTime) && serverTime > 0 ? Math.round(serverTime - Date.now()) : null;

      const { server, created } = await repo.touchServer(pool, { id, customerId: client.customerId, driftMs });
      if (server.customerId !== client.customerId) {
        metrics.inc('server_foreign_total', { customer: client.customerId });
        throw new ServerIdentityError(403, ERRORS.SERVER_FORBIDDEN, 'this server UUID is registered for another customer');
      }
      if (server.blocked) throw new ServerIdentityError(403, ERRORS.SERVER_BLOCKED, 'this server UUID is blocked');
      if (created) {
        log(`registered new customer server ${id} for customer ${client.customerId}`);
        onAlert({ type: 'new_server_uuid', serverId: id, customerId: client.customerId });
      }
      if (driftMs !== null) {
        metrics.set('server_clock_drift_ms', { server: id }, driftMs);
        const last = lastDriftAlert.get(id) ?? 0;
        if (Math.abs(driftMs) > clockDriftAlertMs && Date.now() - last > DRIFT_ALERT_EVERY_MS) {
          lastDriftAlert.set(id, Date.now());
          onAlert({ type: 'clock_drift', serverId: id, customerId: client.customerId, driftMs });
        }
      }
      return { id, customerId: client.customerId };
    },
  };
}
