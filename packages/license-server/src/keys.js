// Signing key set (ES256), persisted as keys.json in the keys directory.
// The first key signs. Retired keys stay published until the overlap period has passed,
// so tokens signed with them keep validating (spec: key rotation keeps old tokens valid).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tmp, file);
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
  let data = await readKeyFile(file);
  if (!data || data.keys.length === 0) {
    data = { keys: [await newKey()] };
    await writeKeyFile(file, data);
  }
  const pruned = prune(data, overlapSeconds);
  if (pruned.keys.length !== data.keys.length) await writeKeyFile(file, pruned);
  return pruned.keys.map((k) => k.jwk);
}

/**
 * Activates a new signing key and retires the current one. Restart the server to use it.
 * @returns {Promise<string>} kid of the new key
 */
export async function rotateSigningKey(keysDir, { overlapSeconds }) {
  const file = path.join(keysDir, 'keys.json');
  const data = (await readKeyFile(file)) ?? { keys: [] };
  const now = Date.now();
  for (const k of data.keys) k.retiredAt ??= now;
  const key = await newKey();
  const next = prune({ keys: [key, ...data.keys] }, overlapSeconds, now);
  await writeKeyFile(file, next);
  return key.jwk.kid;
}

/** Public part of a private JWK. */
export function publicJwk(jwk) {
  const { d, ...pub } = jwk;
  return pub;
}
