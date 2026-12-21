import { createHash } from 'node:crypto';

/** RFC 7638 thumbprint of an EC JWK, computed independently of the library under test. */
export async function calculateThumbprint(jwk) {
  return createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest('base64url');
}
