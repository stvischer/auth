// Dependency-free event bus (design D10). Works the same in browsers and Node.

/**
 * @typedef {(payload: any, name: string) => void} Listener
 */

export class EventBus {
  /** @type {Map<string, Set<Listener>>} */
  #listeners = new Map();

  /**
   * Subscribes to an event, or to every event with '*'. Returns an unsubscribe function.
   * @param {string} event
   * @param {Listener} listener
   * @returns {() => void}
   */
  on(event, listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    const set = this.#listeners.get(event);
    set.add(listener);
    return () => this.off(event, listener);
  }

  /**
   * Like on(), but the listener runs at most once.
   * @param {string} event
   * @param {Listener} listener
   */
  once(event, listener) {
    const wrapper = (payload, name) => {
      off();
      listener(payload, name);
    };
    /** @type {any} */ (wrapper).original = listener;
    const off = this.on(event, wrapper);
    return off;
  }

  /**
   * @param {string} event
   * @param {Listener} listener
   */
  off(event, listener) {
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const l of set) {
      if (l === listener || /** @type {any} */ (l).original === listener) set.delete(l);
    }
    if (set.size === 0) this.#listeners.delete(event);
  }

  /**
   * Calls every listener of `event`, then every '*' listener. A throwing listener doesn't stop
   * the others; its error is emitted as an `error` event. Errors inside `error` listeners are
   * only logged, to avoid loops.
   * @param {string} event
   * @param {any} payload
   */
  emit(event, payload) {
    const run = (set) => {
      for (const listener of [...(set ?? [])]) {
        try {
          listener(payload, event);
        } catch (error) {
          if (event === 'error') {
            console.error('[auth-client] error listener threw', error);
          } else {
            this.emit('error', { error, event });
          }
        }
      }
    };
    run(this.#listeners.get(event));
    run(this.#listeners.get('*'));
  }

  /** Number of listeners for an event (for tests and debugging). */
  listenerCount(event) {
    return this.#listeners.get(event)?.size ?? 0;
  }
}
