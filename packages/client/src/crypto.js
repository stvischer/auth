// WebCrypto helpers: PKCE, the non-extractable offline key, its thumbprint and the offline proof.
// Only standard APIs (crypto.subtle, crypto.getRandomValues), so this runs in browsers and Node.

const enc = new TextEncoder();

/** @param {ArrayBuffer | Uint8Array} bytes */
export function base64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlDecode(text) {
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomString(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** PKCE pair (RFC 7636, S256). */
export async function createPkce() {
  const verifier = randomString(32);
  const challenge = base64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  return { verifier, challenge };
}

/** Decodes a JWT payload without verifying it (the server verifies). */
export function decodeJwt(token) {
  try {
    return JSON.parse(new TextDecoder().decode(base64urlDecode(token.split('.')[1])));
  } catch {
    return null;
  }
}

/**
 * Creates the offline key pair (design D11.2). The private key is non-extractable.
 * @returns {Promise<{ privateKey: CryptoKey, publicKey: CryptoKey }>}
 */
export function generateOfflineKey() {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
}

/** RFC 7638 SHA-256 thumbprint of an EC public JWK. */
export async function thumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64url(await crypto.subtle.digest('SHA-256', enc.encode(canonical)));
}

export async function publicJwk(keyPair) {
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return { kty, crv, x, y };
}

/**
 * Signs the offline proof JWT (docs/protocol.md section 8).
 * @param {{ privateKey: CryptoKey, publicKey: CryptoKey }} keyPair
 * @param {string} htu
 */
export async function signProof(keyPair, htu) {
  const header = { alg: 'ES256', typ: 'offline-proof+jwt', jwk: await publicJwk(keyPair) };
  const payload = { htm: 'POST', htu, iat: Math.floor(Date.now() / 1000), jti: randomString(16) };
  const input = `${base64url(enc.encode(JSON.stringify(header)))}.${base64url(enc.encode(JSON.stringify(payload)))}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, enc.encode(input));
  return `${input}.${base64url(signature)}`;
}
