// Revocation state of the customer server:
// - denylist: sid → { reason, sub }, kept at least as long as a revoked session's tokens could be used,
// - cutoffs: sub → { at, sid } from offline logins (design D11.4),
// - known sessions: sub → sid → last seen, so an offline login can revoke sessions by sid.
// Two implementations: in memory with a disk snapshot (one instance), and Redis (several instances).

const SNAPSHOT = 'sessions.json';

/**
 * @typedef {{
 *   revoke(sid: string, entry: { reason: string, sub?: string }): Promise<boolean>,
 *   revokedReason(sid: string): Promise<string | null>,
 *   setCutoff(sub: string, cutoff: { at: number, sid: string }): Promise<void>,
 *   getCutoff(sub: string): Promise<{ at: number, sid: string } | null>,
 *   noteSession(sub: string, sid: string, at?: number): Promise<void>,
 *   sessionsOf(sub: string): Promise<{ sid: string, at: number }[]>,
 *   flush(): Promise<void>,
 *   close(): Promise<void>,
 * }} SessionStore
 */

/**
 * @param {{ state: ReturnType<typeof import('./state.js').createStateDir>, ttlSeconds: number, now?: () => number }} deps
 * @returns {Promise<SessionStore>}
 */
export async function createMemorySessionStore({ state, ttlSeconds, now = () => Date.now() }) {
  const snapshot = (await state.readJson(SNAPSHOT)) ?? {};
  /** @type {Map<string, { reason: string, sub?: string, until: number }>} */
  const denied = new Map(Object.entries(snapshot.denied ?? {}));
  /** @type {Map<string, { at: number, sid: string, until: number }>} */
  const cutoffs = new Map(Object.entries(snapshot.cutoffs ?? {}));
  /** @type {Map<string, Map<string, number>>} */
  const known = new Map();
  let dirty = false;
  let timer = null;

  const ttl = ttlSeconds * 1000;
  function sweep() {
    const t = now();
    for (const [k, v] of denied) if (v.until < t) denied.delete(k);
    for (const [k, v] of cutoffs) if (v.until < t) cutoffs.delete(k);
    for (const [sub, m] of known) {
      for (const [sid, at] of m) if (at + ttl < t) m.delete(sid);
      if (m.size === 0) known.delete(sub);
    }
  }
  async function flush() {
    if (!dirty) return;
    dirty = false;
    sweep();
    await state.writeJson(SNAPSHOT, { denied: Object.fromEntries(denied), cutoffs: Object.fromEntries(cutoffs) });
  }
  function changed() {
    dirty = true;
    timer ??= setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, 200);
    timer.unref?.();
  }

  return {
    async revoke(sid, { reason, sub }) {
      const existing = denied.get(sid);
      denied.set(sid, { reason: existing?.reason ?? reason, sub, until: now() + ttl });
      changed();
      return !existing;
    },
    async revokedReason(sid) {
      const e = denied.get(sid);
      return e && e.until >= now() ? e.reason : null;
    },
    async setCutoff(sub, { at, sid }) {
      cutoffs.set(sub, { at, sid, until: now() + ttl });
      changed();
    },
    async getCutoff(sub) {
      const c = cutoffs.get(sub);
      return c && c.until >= now() ? { at: c.at, sid: c.sid } : null;
    },
    async noteSession(sub, sid, at = now()) {
      let m = known.get(sub);
      if (!m) known.set(sub, (m = new Map()));
      if (!m.has(sid)) m.set(sid, at);
    },
    async sessionsOf(sub) {
      return [...(known.get(sub) ?? new Map())].map(([sid, at]) => ({ sid, at }));
    },
    flush,
    async close() {
      clearTimeout(timer);
      timer = null;
      await flush();
    },
  };
}

/**
 * Redis-backed store, shared by every instance of one customer server (same SERVER_ID).
 * @param {{ redis: import('redis').RedisClientType, prefix: string, ttlSeconds: number }} deps
 * @returns {SessionStore}
 */
export function createRedisSessionStore({ redis, prefix, ttlSeconds }) {
  const k = (...parts) => [prefix, ...parts].join(':');
  return {
    async revoke(sid, { reason, sub }) {
      const set = await redis.set(k('deny', sid), JSON.stringify({ reason, sub }), { EX: ttlSeconds, NX: true });
      if (set === null) await redis.expire(k('deny', sid), ttlSeconds);
      return set !== null;
    },
    async revokedReason(sid) {
      const raw = await redis.get(k('deny', sid));
      return raw ? JSON.parse(String(raw)).reason : null;
    },
    async setCutoff(sub, cutoff) {
      await redis.set(k('cutoff', sub), JSON.stringify(cutoff), { EX: ttlSeconds });
    },
    async getCutoff(sub) {
      const raw = await redis.get(k('cutoff', sub));
      return raw ? JSON.parse(String(raw)) : null;
    },
    async noteSession(sub, sid, at = Date.now()) {
      await redis.hSetNX(k('known', sub), sid, String(at));
      await redis.expire(k('known', sub), ttlSeconds);
    },
    async sessionsOf(sub) {
      const all = await redis.hGetAll(k('known', sub));
      return Object.entries(all).map(([sid, at]) => ({ sid, at: Number(at) }));
    },
    async flush() {},
    async close() {},
  };
}

/**
 * Fan-out of session events across instances (design D7). Without Redis it is a local loop.
 * @param {{ redis?: { publisher: any, subscriber: any }, channel: string, log: Function }} deps
 */
export async function createEventBus({ redis, channel, log }) {
  /** @type {Set<(event: object) => void>} */
  const listeners = new Set();
  const deliver = (event) => {
    for (const l of listeners) {
      try {
        l(event);
      } catch (error) {
        log('event listener failed', error.message);
      }
    }
  };
  if (redis) {
    await redis.subscriber.subscribe(channel, (message) => {
      try {
        deliver(JSON.parse(message));
      } catch (error) {
        log('bad event on', channel, error.message);
      }
    });
  }
  return {
    async publish(event) {
      if (redis) await redis.publisher.publish(channel, JSON.stringify(event));
      else deliver(event);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (redis) await redis.subscriber.unsubscribe(channel).catch(() => {});
    },
  };
}
