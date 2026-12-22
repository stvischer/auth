// Signing key set (ES256), persisted as keys.json in the keys directory.
// The first key signs. Retired keys stay published until the overlap period has passed,
// so tokens signed with them keep validating (spec: key rotation keeps old tokens valid).
//
// Several license server instances (and the rotation CLI) may share one keys directory. Every
// change to keys.json (first key, pruning, rotation) runs under a lock file, so two instances
// starting on an empty directory end up with the same key, and pruning at startup cannot
// overwrite a rotation. Reading a file that needs no change takes no lock.
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exportJWK, generateKeyPair, calculateJwkThumbprint } from 'jose';

/**
 * @typedef {{ jwk: Record<string, string>, createdAt: number, retiredAt?: number }} StoredKey
 * @typedef {{ keys: StoredKey[] }} KeyFile
 */

async function newKey() {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(privateKey);
  jwk.kid = await calculateJwkThumbprint(jwk);
  jwk.alg = 'ES256';
  jwk.use = 'sig';
  return { jwk, createdAt: Date.now() };
}

async function readKeyFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeKeyFile(file, data) {
  // A unique name per write: two writes in one process must not share the temporary file.
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** A lock left behind by a crashed process is removed after this long. Holding it takes milliseconds. */
const STALE_LOCK_MS = 30_000;

/**
 * Runs `fn` while holding `<file>.lock`, created exclusively, so it serializes processes and
 * callers within one process alike.
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<T>}
 */
async function withKeyFileLock(file, fn, { timeoutMs = 10_000 } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      const handle = await open(lock, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out waiting for ${lock}; if no license server or key rotation is running, remove it`, { cause: error });
      }
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

/** Drops retired keys whose overlap period has ended. */
function prune(data, overlapSeconds, now = Date.now()) {
  return { keys: data.keys.filter((k) => !k.retiredAt || now - k.retiredAt < overlapSeconds * 1000) };
}

/**
 * Loads the key set, creating a first key if none exists.
 * @param {string} keysDir
 * @param {{ overlapSeconds: number }} options
 * @returns {Promise<Record<string, string>[]>} private JWKs, signing key first
 */
export async function loadSigningKeys(keysDir, { overlapSeconds }) {
  const file = path.join(keysDir, 'keys.json');
  const needsChange = (data) => !data || data.keys.length === 0 || prune(data, overlapSeconds).keys.length !== data.keys.length;
  const current = await readKeyFile(file);
  if (!needsChange(current)) return current.keys.map((k) => k.jwk);
  return withKeyFileLock(file, async () => {
    // Read again under the lock: another instance may have created the key in the meantime.
    let data = await readKeyFile(file);
    if (!data || data.keys.length === 0) {
      data = { keys: [await newKey()] };
      await writeKeyFile(file, data);
    }
    const pruned = prune(data, overlapSeconds);
    if (pruned.keys.length !== data.keys.length) await writeKeyFile(file, pruned);
    return pruned.keys.map((k) => k.jwk);
  });
}

/**
 * Activates a new signing key and retires the current one. Restart the server to use it.
 * @returns {Promise<string>} kid of the new key
 */
export async function rotateSigningKey(keysDir, { overlapSeconds }) {
  const file = path.join(keysDir, 'keys.json');
  return withKeyFileLock(file, async () => {
    const data = (await readKeyFile(file)) ?? { keys: [] };
    const now = Date.now();
    for (const k of data.keys) k.retiredAt ??= now;
    const key = await newKey();
    const next = prune({ keys: [key, ...data.keys] }, overlapSeconds, now);
    await writeKeyFile(file, next);
    return key.jwk.kid;
  });
}

/** Public part of a private JWK. */
export function publicJwk(jwk) {
  const { d, ...pub } = jwk;
  return pub;
}
