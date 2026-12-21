// Fixed-window rate limiter for the login form, in memory per instance.
//
// Keys are partly chosen by clients (`account:<e-mail>`), so the map is bounded: expired windows are
// swept at most once a minute (once a second while the map is full), and when it is still full the
// oldest windows are dropped. Dropping a live window resets its count; an attacker would have to
// create `maxKeys` fresh keys within one window to do that on purpose.

/**
 * @param {{ maxKeys?: number, now?: () => number }} [opts]
 * @returns {(key: string, limit: { max: number, windowSeconds: number }) => boolean}  false when over the limit
 */
export function createRateLimiter({ maxKeys = 100_000, now = () => Date.now() } = {}) {
  /** @type {Map<string, { start: number, end: number, count: number }>} */
  const windows = new Map();
  let lastSweep = now();

  function sweep(t) {
    lastSweep = t;
    for (const [key, w] of windows) if (t >= w.end) windows.delete(key);
  }

  const limiter = (key, { max, windowSeconds }) => {
    const t = now();
    const full = windows.size >= maxKeys;
    if (t - lastSweep >= 60_000 || (full && t - lastSweep >= 1000)) sweep(t);
    const w = windows.get(key);
    if (w && t < w.end) {
      w.count += 1;
      return w.count <= max;
    }
    if (w) windows.delete(key);
    while (windows.size >= maxKeys) windows.delete(/** @type {string} */ (windows.keys().next().value));
    windows.set(key, { start: t, end: t + windowSeconds * 1000, count: 1 });
    return max >= 1;
  };
  /** Number of tracked windows (for tests and metrics). */
  limiter.size = () => windows.size;
  return limiter;
}
