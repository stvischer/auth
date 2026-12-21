// Circuit breaker on the license server (design D11): offline after N failures, online after M successes.
// Only the customer server decides; nothing a client sends changes the mode.
import { MODES } from './protocol.js';

/**
 * @param {{
 *   check: () => Promise<void>,
 *   intervalSeconds: number,
 *   failuresToOffline: number,
 *   successesToOnline: number,
 *   initialMode: string,
 *   onChange: (mode: string, previous: string) => void,
 *   log: Function,
 * }} deps
 */
export function createCircuitBreaker({ check, intervalSeconds, failuresToOffline, successesToOnline, initialMode, onChange, log }) {
  let mode = initialMode === MODES.OFFLINE ? MODES.OFFLINE : MODES.ONLINE;
  let failures = 0;
  let successes = 0;
  let lastCheck = null;
  let lastError = null;
  let timer = null;
  let running = null;

  function set(next) {
    if (next === mode) return;
    const previous = mode;
    mode = next;
    log(`mode -> ${mode}${lastError ? ` (${lastError})` : ''}`);
    onChange(mode, previous);
  }

  async function runCheck() {
    try {
      await check();
      failures = 0;
      successes += 1;
      lastError = null;
      if (mode === MODES.OFFLINE && successes >= successesToOnline) set(MODES.ONLINE);
    } catch (error) {
      successes = 0;
      failures += 1;
      lastError = error.message;
      if (mode === MODES.ONLINE && failures >= failuresToOffline) set(MODES.OFFLINE);
    } finally {
      lastCheck = new Date();
    }
  }

  return {
    get mode() {
      return mode;
    },
    status: () => ({ lastCheck: lastCheck?.toISOString() ?? null, lastError, failures, successes }),
    /** Runs one check now (serialized with the timer). */
    tick() {
      running ??= runCheck().finally(() => {
        running = null;
      });
      return running;
    },
    /** A failed call elsewhere (relay, refresh) counts like a failed health check. */
    reportFailure(error) {
      successes = 0;
      failures += 1;
      lastError = error?.message ?? String(error);
      if (mode === MODES.ONLINE && failures >= failuresToOffline) set(MODES.OFFLINE);
    },
    start() {
      this.tick();
      timer = setInterval(() => this.tick(), intervalSeconds * 1000);
      timer.unref?.();
    },
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
