// Storage adapters for the refresh token, the offline key and the user claims.
// Access tokens are never stored: they live in memory only (spec client-library).

/**
 * @typedef {{
 *   get(key: string): Promise<any>,
 *   set(key: string, value: any): Promise<void>,
 *   delete(key: string): Promise<void>,
 * }} StorageAdapter
 */

/** In-memory storage (Node default, and fallback when IndexedDB is missing). */
export function memoryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

/**
 * IndexedDB storage shared by all tabs of one origin (design D12). CryptoKey objects are
 * stored as they are, so the offline key stays non-extractable.
 * @param {string} [name]
 * @returns {StorageAdapter}
 */
export function indexedDbStorage(name = 'auth-client') {
  let dbPromise;
  const open = () =>
    (dbPromise ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run('readonly', (s) => s.get(key)),
    set: (key, value) => run('readwrite', (s) => s.put(value, key)).then(() => {}),
    delete: (key) => run('readwrite', (s) => s.delete(key)).then(() => {}),
  };
}

/** Default storage for the environment. */
export function defaultStorage(clientId) {
  if (typeof indexedDB !== 'undefined') return indexedDbStorage(`auth-client:${clientId}`);
  return memoryStorage();
}
