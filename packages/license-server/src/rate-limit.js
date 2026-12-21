// Fixed-window rate limiter, in memory per instance. Keys are e.g. `account:<email>`, `ip:<addr>`,
// `server:<uuid>`. Behind a load balancer each instance counts on its own, which keeps the limit
// within a factor of the instance count; good enough for abuse protection.

export function createRateLimiter({ now = () => Date.now() } = {}) {
  /** @type {Map<string, { start: number, count: number }>} */
  const windows = new Map();
  let lastSweep = now();

  function sweep(t) {
    if (t - lastSweep < 60_000) return;
    lastSweep = t;
    for (const [k, w] of windows) if (t - w.start > 3600_000) windows.delete(k);
  }

  return {
    /**
     * Counts one hit. Returns false when the limit for this key is exceeded.
     * @param {string} key
     * @param {{ max: number, windowSeconds: number }} limit
     */
    hit(key, { max, windowSeconds }) {
      const t = now();
      sweep(t);
      const w = windows.get(key);
      if (!w || t - w.start >= windowSeconds * 1000) {
        windows.set(key, { start: t, count: 1 });
        return true;
      }
      w.count += 1;
      return w.count <= max;
    },
    reset(key) {
      windows.delete(key);
    },
  };
}
