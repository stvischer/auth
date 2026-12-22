// Outbox worker: delivers committed `session.revoked` events (design D6).
// - publishes each event once to the session events channel (in-process listeners and Redis),
// - POSTs a signed logout token to the customer's back-channel URI, retrying with backoff,
// - alerts after repeated failures and gives up after maxAttempts.
// Several license server instances can run it: rows are claimed with SKIP LOCKED.
import { transaction } from './db/index.js';
import { findClient } from './repository.js';
import { SESSION_REVOKED } from './sessions.js';

/**
 * @param {{
 *   pool: import('./db/index.js').Pool,
 *   signer: Awaited<ReturnType<typeof import('./signer.js').createSigner>>,
 *   publish: (type: string, payload: object) => Promise<void> | void,
 *   options: { outboxPollIntervalMs: number, backchannel: { baseMs?: number, maxMs?: number, alertAfterAttempts?: number, maxAttempts?: number, timeoutMs?: number } },
 *   onAlert: (alert: object) => void,
 *   metrics: ReturnType<typeof import('./metrics.js').createMetrics>,
 *   log: (...args: unknown[]) => void,
 *   fetchImpl?: typeof fetch,
 * }} deps
 */
export function createOutboxWorker({ pool, signer, publish, options, onAlert, metrics, log, fetchImpl = fetch }) {
  const { baseMs, maxMs, alertAfterAttempts, maxAttempts, timeoutMs } = options.backchannel;
  let timer = null;
  let running = false;
  let again = false;
  let stopped = false;

  async function claim() {
    return transaction(pool, async (conn) => {
      const rows = await conn.query(
        `SELECT * FROM outbox WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ?
         ORDER BY id LIMIT 20${conn.sql.forUpdate({ skipLocked: true })}`,
        [new Date()],
      );
      if (rows.length) {
        // Lease the rows so another instance doesn't pick them up while we deliver.
        const until = new Date(Date.now() + timeoutMs * 2);
        await conn.query('UPDATE outbox SET next_attempt_at = ? WHERE id IN (?)', [until, rows.map((r) => r.id)]);
      }
      return rows;
    });
  }

  async function deliver(row) {
    const event = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    if (row.attempts === 0) {
      // The session events channel gets each event exactly once, on the first attempt.
      await publish(row.type, event);
    }
    if (row.type !== SESSION_REVOKED) return { done: true };
    const client = await findClient(pool, event.clientId);
    if (!client?.backchannelLogoutUri) return { done: true };
    const logoutToken = await signer.logoutToken({ clientId: client.clientId, sub: event.sub, sid: event.sid, reason: event.reason });
    const started = Date.now();
    const res = await fetchImpl(client.backchannelLogoutUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: logoutToken }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    metrics.observe('backchannel_delivery_ms', Date.now() - started);
    if (!res.ok) throw new Error(`back-channel ${client.backchannelLogoutUri} answered ${res.status}`);
    return { done: true };
  }

  async function processRow(row) {
    try {
      await deliver(row);
      await pool.query('UPDATE outbox SET delivered_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?', [new Date(), row.id]);
      metrics.inc('backchannel_delivered_total');
    } catch (error) {
      const attempts = row.attempts + 1;
      const message = String(error.cause?.code ?? error.message).slice(0, 1000);
      metrics.inc('backchannel_failed_attempts_total');
      if (attempts >= maxAttempts) {
        await pool.query('UPDATE outbox SET failed_at = ?, attempts = ?, last_error = ? WHERE id = ?', [new Date(), attempts, message, row.id]);
        onAlert({ type: 'backchannel_gave_up', outboxId: row.id, attempts, error: message });
        return;
      }
      const delay = Math.min(maxMs, baseMs * 2 ** (attempts - 1));
      await pool.query('UPDATE outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?', [
        attempts,
        message,
        new Date(Date.now() + delay),
        row.id,
      ]);
      if (attempts === alertAfterAttempts) onAlert({ type: 'backchannel_failing', outboxId: row.id, attempts, error: message });
    }
  }

  async function tick() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const rows = await claim();
        await Promise.all(rows.map(processRow));
        if (rows.length === 20) again = true;
      } while (again && !stopped);
    } catch (error) {
      log('outbox tick failed', error.message);
    } finally {
      running = false;
    }
  }

  return {
    start() {
      stopped = false;
      timer = setInterval(tick, options.outboxPollIntervalMs);
      timer.unref?.();
      tick();
    },
    /** Called after a commit that queued events, so delivery doesn't wait for the next poll. */
    wake() {
      if (!stopped) setImmediate(tick);
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      while (running) await new Promise((r) => setTimeout(r, 10));
    },
    /** For tests: process until nothing is due. */
    drain: tick,
  };
}
