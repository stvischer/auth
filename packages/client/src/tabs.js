// Tab coordinators (design D12). The client talks to an internal interface:
//
//   coordinator.start({ onLeaderChange(isLeader), onMessage(msg) })
//   coordinator.isLeader          → boolean
//   coordinator.post(msg)          → broadcast to the other tabs (never to itself)
//   coordinator.takeOver()        → Promise: become leader now (Web Locks `steal`)
//   coordinator.withLoginLock(fn) → run fn while holding the login lock
//   coordinator.stop()
//
// Node and other environments without tabs use the single-process coordinator: always leader.
import { MultiTabUnsupported } from './errors.js';
import { tabNames } from './protocol.js';

/** In-process mutex for the login lock. */
function createMutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(() => fn());
    tail = run.catch(() => {});
    return run;
  };
}

export function singleTabCoordinator() {
  const lock = createMutex();
  return {
    kind: 'single',
    isLeader: true,
    start({ onLeaderChange }) {
      queueMicrotask(() => onLeaderChange?.(true));
    },
    post() {},
    async takeOver() {},
    withLoginLock: lock,
    stop() {},
  };
}

/** Returns the name of the first missing browser API, or null when multi-tab works. */
export function missingTabApi(globals = globalThis) {
  if (typeof globals.BroadcastChannel !== 'function') return 'BroadcastChannel';
  if (!globals.navigator?.locks?.request) return 'Web Locks';
  return null;
}

/**
 * Browser coordinator: leader election with Web Locks, messages over BroadcastChannel.
 * @param {string} clientId
 */
export function browserTabCoordinator(clientId) {
  const names = tabNames(clientId);
  const locks = globalThis.navigator.locks;
  let channel;
  let hooks = {};
  let stopped = false;
  let release; // resolves the promise that keeps the leader lock held
  let pending; // AbortController of the waiting lock request

  const coordinator = {
    kind: 'browser',
    isLeader: false,

    start(h) {
      hooks = h;
      channel = new BroadcastChannel(names.channel);
      channel.onmessage = (e) => hooks.onMessage?.(e.data);
      queue();
      // Re-check when the tab comes back: a frozen leader may have been replaced meanwhile.
      globalThis.document?.addEventListener?.('visibilitychange', onVisible);
    },

    post(message) {
      if (!stopped) channel?.postMessage(message);
    },

    /** Takes the leader lock from a leader that doesn't answer (`steal: true`). */
    takeOver() {
      if (coordinator.isLeader || stopped) return Promise.resolve();
      return steal();
    },

    withLoginLock(fn) {
      return locks.request(names.loginLock, () => fn());
    },

    stop() {
      stopped = true;
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      pending?.abort();
      release?.();
      channel?.close();
    },
  };

  function setLeader(value) {
    if (coordinator.isLeader === value) return;
    coordinator.isLeader = value;
    hooks.onLeaderChange?.(value);
  }

  /** Callback that holds the leader lock until release() or until another tab steals it. */
  function holder() {
    if (stopped) return undefined;
    setLeader(true);
    return new Promise((resolve) => {
      release = resolve;
    });
  }

  /** The lock request failed: either we cancelled a queued request, or another tab stole the lock. */
  function onLost(ctrl) {
    return () => {
      if (ctrl?.signal.aborted) return; // cancelled by takeOver()
      setLeader(false);
      if (!stopped) queue();
    };
  }

  /** Waits in line for the leader lock. */
  function queue() {
    const ctrl = new AbortController();
    pending = ctrl;
    locks.request(names.leaderLock, { signal: ctrl.signal }, holder).then(() => {
      if (!stopped && coordinator.isLeader) {
        setLeader(false);
        queue();
      }
    }, onLost(ctrl));
  }

  /** Takes the lock now, replacing the waiting request. */
  function steal() {
    pending?.abort();
    pending = null;
    return /** @type {Promise<void>} */ (
      new Promise((resolve) => {
        locks
          .request(names.leaderLock, { steal: true }, () => {
            const held = holder();
            resolve();
            return held;
          })
          .catch(onLost(null));
      })
    );
  }

  async function onVisible() {
    if (globalThis.document?.visibilityState !== 'visible' || stopped) return;
    // A tab that isn't leader always has a request waiting in line, so the lock moves on its own.
    // The client re-syncs its state (and the leader refreshes a token that went stale while frozen).
    hooks.onVisible?.();
  }

  return coordinator;
}

/**
 * Picks the coordinator for the environment. `tabs: false` forces single-tab mode.
 * @returns {{ coordinator: ReturnType<typeof singleTabCoordinator>, warning?: MultiTabUnsupported }}
 */
export function chooseCoordinator(clientId, tabs) {
  if (tabs && typeof tabs === 'object') return { coordinator: tabs };
  const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
  if (tabs === false || !isBrowser) return { coordinator: singleTabCoordinator() };
  const missing = missingTabApi();
  if (missing) return { coordinator: singleTabCoordinator(), warning: new MultiTabUnsupported(missing) };
  return { coordinator: browserTabCoordinator(clientId) };
}
