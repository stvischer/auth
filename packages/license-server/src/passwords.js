// Account password hashing: argon2id (hash-wasm, no native build), PHC string format.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2id, argon2Verify } from 'hash-wasm';

/** OWASP-recommended argon2id parameters (19 MiB, 2 passes). Stored inside each hash. */
export const DEFAULT_ARGON2 = Object.freeze({ memorySize: 19456, iterations: 2, parallelism: 1, hashLength: 32 });

/**
 * @param {string} password
 * @param {Partial<typeof DEFAULT_ARGON2>} [params]
 * @returns {Promise<string>} PHC-encoded argon2id hash
 */
export async function hashPassword(password, params = {}) {
  if (typeof password !== 'string' || password.length === 0) throw new TypeError('password must be a non-empty string');
  const p = { ...DEFAULT_ARGON2, ...params };
  return argon2id({ password, salt: randomBytes(16), ...p, outputType: 'encoded' });
}

/**
 * Verifies a password against a stored hash. Never throws for a wrong password.
 * @param {string} password
 * @param {string} hash
 */
export async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string' || !hash.startsWith('$argon2id$')) return false;
  try {
    return await argon2Verify({ password, hash });
  } catch {
    return false;
  }
}

// A real hash of a random password, verified against when the account doesn't exist, so a login
// for an unknown e-mail takes as long as one with a wrong password.
let dummyHash;
export async function verifyAgainstDummy(password) {
  dummyHash ??= await hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(password, dummyHash);
  return false;
}

// Client secrets are stored as `sha256:<hex>`, never in plain text (security review, finding 2).
// They are random, high-entropy machine secrets, so a fast hash is enough; a slow password hash
// would only add latency to every token request. MariaDB's SHA2() produces the same value, which
// lets migration 2 convert existing rows in SQL.
const CLIENT_SECRET_PREFIX = 'sha256:';
const sha256Hex = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');

/** @param {string} secret */
export function hashClientSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) throw new TypeError('client secret must be a non-empty string');
  return `${CLIENT_SECRET_PREFIX}${sha256Hex(secret)}`;
}

/**
 * Checks a presented client secret against the stored hash in constant time. Anything stored
 * without the prefix (a plain-text secret) never matches.
 */
export function verifyClientSecret(presented, stored) {
  if (typeof presented !== 'string' || typeof stored !== 'string' || !stored.startsWith(CLIENT_SECRET_PREFIX)) return false;
  return safeEqual(`${CLIENT_SECRET_PREFIX}${sha256Hex(presented)}`, stored);
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
