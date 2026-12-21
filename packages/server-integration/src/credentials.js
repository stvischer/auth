// Local credential store for offline login (design D13, spec customer-server-login).
// - argon2id on the customer server, salt = 16 random bytes (stored) + first 8 bytes of SERVER_ID (not stored),
// - the hash is encrypted with AES-256-GCM, key = HKDF-SHA256(store key), fresh 12-byte nonce,
//   AAD = SERVER_ID + sub, so a record copied to another user or server doesn't decrypt,
// - plaintext passwords are never stored or logged.
// The storage itself is an adapter; the default is SQLite (node:sqlite) in the state directory.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2id } from 'hash-wasm';

export const ARGON2_PARAMS = Object.freeze({ memorySize: 19456, iterations: 2, parallelism: 1, hashLength: 32 });

/**
 * @typedef {{
 *   sub: string,
 *   email: string,
 *   claims: Record<string, unknown>,
 *   credentialsVersion: number,
 *   salt: Buffer,
 *   params: typeof ARGON2_PARAMS,
 *   nonce: Buffer,
 *   ciphertext: Buffer,
 *   updatedAt: number,
 * }} CredentialRecord
 *
 * @typedef {{
 *   get(sub: string): Promise<CredentialRecord | null>,
 *   getByEmail(email: string): Promise<CredentialRecord | null>,
 *   put(record: CredentialRecord): Promise<void>,
 *   delete(sub: string): Promise<void>,
 *   deleteAll(): Promise<void>,
 *   list(): Promise<CredentialRecord[]>,
 *   getMeta(key: string): Promise<string | null>,
 *   setMeta(key: string, value: string): Promise<void>,
 *   close(): Promise<void>,
 * }} CredentialStoreAdapter
 */

/** The 8 bytes of the server UUID that complete the salt: its first three groups. */
export function serverSaltPart(serverId) {
  return Buffer.from(serverId.replace(/-/g, '').slice(0, 16), 'hex');
}

function deriveKey(storeKey) {
  return Buffer.from(hkdfSync('sha256', Buffer.from(String(storeKey), 'utf8'), Buffer.from('auth-server credential store'), Buffer.from('aes-256-gcm v1'), 32));
}

const aad = (serverId, sub) => Buffer.from(`${serverId}\u0000${sub}`, 'utf8');

async function argon(password, salt16, serverId, params) {
  const salt = Buffer.concat([salt16, serverSaltPart(serverId)]);
  return Buffer.from(await argon2id({ password, salt, ...params, outputType: 'binary' }));
}

/**
 * @param {{ adapter: CredentialStoreAdapter, serverId: string, storeKey: string, log: Function }} deps
 */
export function createCredentialStore({ adapter, serverId, storeKey, log }) {
  const key = deriveKey(storeKey);

  function encrypt(hash, sub) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(serverId, sub));
    const ciphertext = Buffer.concat([cipher.update(hash), cipher.final(), cipher.getAuthTag()]);
    return { nonce, ciphertext };
  }

  function decrypt(record) {
    const data = Buffer.from(record.ciphertext);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.nonce));
    decipher.setAAD(aad(serverId, record.sub));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  }

  return {
    adapter,

    /** Wipes the store when it was created with another SERVER_ID (spec: server UUID changed). */
    async checkServerId() {
      const stored = await adapter.getMeta('server_id');
      if (stored && stored !== serverId) {
        log(
          `WARNING: SERVER_ID changed from ${stored} to ${serverId}; wiping the credential store. Users need one online login each before offline login works again.`,
        );
        await adapter.deleteAll();
      }
      await adapter.setMeta('server_id', serverId);
    },

    /** Stores or refreshes a user after a successful online login. */
    async save({ sub, email, password, claims, credentialsVersion }) {
      const salt = randomBytes(16);
      const hash = await argon(password, salt, serverId, ARGON2_PARAMS);
      const { nonce, ciphertext } = encrypt(hash, sub);
      hash.fill(0);
      await adapter.put({
        sub,
        email: String(email).toLowerCase(),
        claims,
        credentialsVersion,
        salt,
        params: ARGON2_PARAMS,
        nonce,
        ciphertext,
        updatedAt: Date.now(),
      });
    },

    /**
     * Checks a password offline. Returns the record on success, null for a wrong password,
     * and `undefined` when the user was never stored (first login needs the license server).
     */
    async verify(email, password) {
      const record = await adapter.getByEmail(String(email).toLowerCase());
      if (!record) return undefined;
      let stored;
      try {
        stored = decrypt(record);
      } catch {
        log(`credential record of ${record.sub} does not decrypt (moved, tampered, or wrong store key)`);
        return null;
      }
      const candidate = await argon(password, Buffer.from(record.salt), serverId, record.params ?? ARGON2_PARAMS);
      const ok = candidate.length === stored.length && timingSafeEqual(candidate, stored);
      return ok ? record : null;
    },

    get: (sub) => adapter.get(sub),
    delete: (sub) => adapter.delete(sub),
    deleteAll: () => adapter.deleteAll(),
    list: () => adapter.list(),
    close: () => adapter.close(),
  };
}

/**
 * Default adapter: SQLite file via node:sqlite (Node ≥ 22.5).
 * @param {string} file
 * @returns {Promise<CredentialStoreAdapter>}
 */
export async function createSqliteAdapter(file) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (
      sub TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      claims TEXT NOT NULL,
      credentials_version INTEGER NOT NULL,
      salt BLOB NOT NULL,
      params TEXT NOT NULL,
      nonce BLOB NOT NULL,
      ciphertext BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const toRecord = (r) =>
    r && {
      sub: r.sub,
      email: r.email,
      claims: JSON.parse(r.claims),
      credentialsVersion: r.credentials_version,
      salt: Buffer.from(r.salt),
      params: JSON.parse(r.params),
      nonce: Buffer.from(r.nonce),
      ciphertext: Buffer.from(r.ciphertext),
      updatedAt: r.updated_at,
    };
  const q = {
    get: db.prepare('SELECT * FROM users WHERE sub = ?'),
    byEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    upsert: db.prepare(`INSERT INTO users (sub, email, claims, credentials_version, salt, params, nonce, ciphertext, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sub) DO UPDATE SET email = excluded.email, claims = excluded.claims,
        credentials_version = excluded.credentials_version, salt = excluded.salt, params = excluded.params,
        nonce = excluded.nonce, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`),
    deleteEmail: db.prepare('DELETE FROM users WHERE email = ? AND sub <> ?'),
    del: db.prepare('DELETE FROM users WHERE sub = ?'),
    delAll: db.prepare('DELETE FROM users'),
    list: db.prepare('SELECT * FROM users ORDER BY email'),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };
  let closed = false;
  return {
    async get(sub) {
      return toRecord(q.get.get(sub));
    },
    async getByEmail(email) {
      return toRecord(q.byEmail.get(email));
    },
    async put(r) {
      q.deleteEmail.run(r.email, r.sub);
      q.upsert.run(r.sub, r.email, JSON.stringify(r.claims ?? {}), r.credentialsVersion, r.salt, JSON.stringify(r.params), r.nonce, r.ciphertext, r.updatedAt);
    },
    async delete(sub) {
      q.del.run(sub);
    },
    async deleteAll() {
      q.delAll.run();
      db.exec('VACUUM');
    },
    async list() {
      return q.list.all().map(toRecord);
    },
    async getMeta(key) {
      const value = q.getMeta.get(key)?.value;
      return value == null ? null : String(value);
    },
    async setMeta(key, value) {
      q.setMeta.run(key, value);
    },
    async close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
