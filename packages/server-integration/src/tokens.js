// Token checks for the customer server:
// - central access tokens (license server JWKS) and our own offline tokens (design D11.2),
// - the customer server's offline signing key, created on first start and kept in the state dir,
// - the offline proof JWT (DPoP-like) bound to the token's `ofk` thumbprint.
import { randomUUID } from 'node:crypto';
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, EmbeddedJWK, exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from 'jose';
import { AMR_OFFLINE, CLAIMS, TOKEN_TYPES } from './protocol.js';

const KEY_FILE = 'offline-key.json';

export class TokenError extends Error {
  /** @param {string} error OAuth error code @param {string} description */
  constructor(error, description) {
    super(description);
    this.error = error;
    this.description = description;
  }
}

/** Loads or creates the customer server's ES256 offline signing key. */
export async function loadOfflineKey(state) {
  let stored = await state.readJson(KEY_FILE);
  if (!stored?.jwk?.d) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const jwk = await exportJWK(privateKey);
    jwk.kid = await calculateJwkThumbprint(jwk);
    stored = { jwk, createdAt: new Date().toISOString() };
    await state.writeJson(KEY_FILE, stored);
  }
  const { d, ...publicJwk } = stored.jwk;
  return {
    kid: stored.jwk.kid,
    privateKey: await importJWK(stored.jwk, 'ES256'),
    publicKey: await importJWK(publicJwk, 'ES256'),
    publicJwk,
  };
}

/**
 * @param {{
 *   options: ReturnType<typeof import('./config.js').resolveOptions>,
 *   central: ReturnType<typeof import('./central.js').createCentralClient>,
 *   offlineKey: Awaited<ReturnType<typeof loadOfflineKey>>,
 * }} deps
 */
export function createTokenService({ options, central, offlineKey }) {
  const { issuer, audience, publicUrl, leewaySeconds, offlineTokenTtlSeconds, serverId } = options;

  /** Which issuer signed this token: 'central', 'offline' or null. */
  function issuerKind(token) {
    let iss;
    try {
      iss = decodeJwt(token).iss;
    } catch {
      return null;
    }
    if (iss === issuer) return 'central';
    if (iss === publicUrl) return 'offline';
    return null;
  }

  /**
   * Verifies a central or offline access token.
   * @param {string} token
   * @param {{ ignoreExpiration?: boolean }} [opts]
   * @returns {Promise<{ claims: Record<string, any>, kind: 'central' | 'offline' }>}
   */
  async function verifyAccessToken(token, { ignoreExpiration = false } = {}) {
    const kind = issuerKind(token);
    if (!kind) throw new TokenError('invalid_token', 'unknown token issuer');
    const verifyOptions = {
      issuer: kind === 'central' ? issuer : publicUrl,
      audience,
      algorithms: ['ES256', 'RS256'],
      clockTolerance: leewaySeconds,
      typ: TOKEN_TYPES.ACCESS,
      ...(ignoreExpiration && { currentDate: new Date(0) }),
    };
    try {
      const key = kind === 'central' ? central.getKey : offlineKey.publicKey;
      const { payload } = await jwtVerify(token, key, verifyOptions);
      if (ignoreExpiration && typeof payload.nbf === 'number' && payload.nbf > Date.now() / 1000 + leewaySeconds) {
        throw new TokenError('invalid_token', 'token not yet valid');
      }
      if (typeof payload.sid !== 'string' || typeof payload.sub !== 'string') {
        throw new TokenError('invalid_token', 'token has no session');
      }
      return { claims: payload, kind };
    } catch (error) {
      if (error instanceof TokenError) throw error;
      throw new TokenError('invalid_token', error.code === 'ERR_JWT_EXPIRED' ? 'token expired' : `token rejected (${error.code ?? error.message})`);
    }
  }

  return {
    issuerKind,
    verifyAccessToken,

    /**
     * Issues an offline access token signed by this customer server.
     * @param {Record<string, any>} claims  sub, sid, auth_time, customer_id, license_id, ofk, ...
     * @param {{ expiresAt?: number }} [opts]  cap in epoch seconds
     */
    async issueOfflineToken(claims, { expiresAt } = {}) {
      const now = Math.floor(Date.now() / 1000);
      const exp = Math.min(now + offlineTokenTtlSeconds, expiresAt ?? Infinity);
      const { sub, sid, iss, aud, exp: _e, iat: _i, nbf: _n, jti: _j, scope, client_id, ...rest } = claims;
      const token = await new SignJWT({
        ...rest,
        sid,
        [CLAIMS.SERVER_ID]: rest[CLAIMS.SERVER_ID] ?? serverId,
        [CLAIMS.AMR]: [AMR_OFFLINE],
        ...(scope && { scope }),
      })
        .setProtectedHeader({ alg: 'ES256', typ: TOKEN_TYPES.ACCESS, kid: offlineKey.kid })
        .setIssuer(publicUrl)
        .setSubject(sub)
        .setAudience(audience)
        .setIssuedAt(now)
        .setExpirationTime(exp)
        .setJti(randomUUID())
        .sign(offlineKey.privateKey);
      return { token, expiresIn: Math.max(0, exp - now), exp };
    },

    /** ID token for an offline login, signed by this customer server. */
    issueOfflineIdToken({ sub, sid, claims, authTime }) {
      return new SignJWT({ ...claims, sid, auth_time: authTime, amr: [AMR_OFFLINE] })
        .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: offlineKey.kid })
        .setIssuer(publicUrl)
        .setSubject(sub)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(`${offlineTokenTtlSeconds}s`)
        .sign(offlineKey.privateKey);
    },

    /**
     * Verifies the offline proof (docs/protocol.md section 8) against the expected thumbprint.
     * @param {string} proof
     * @param {{ ofk: string, htu: string, seenJti: (jti: string, ttlSeconds: number) => boolean }} expected
     */
    async verifyProof(proof, { ofk, htu, seenJti }) {
      if (typeof proof !== 'string') throw new TokenError('invalid_token', 'proof is required');
      let header;
      try {
        header = decodeProtectedHeader(proof);
      } catch {
        throw new TokenError('invalid_token', 'malformed proof');
      }
      if (header.typ !== TOKEN_TYPES.OFFLINE_PROOF || header.alg !== 'ES256' || !header.jwk) {
        throw new TokenError('invalid_token', 'proof must be an ES256 offline-proof+jwt with an embedded jwk');
      }
      if (!ofk || (await calculateJwkThumbprint(header.jwk)) !== ofk) {
        throw new TokenError('invalid_token', 'proof key does not match the token');
      }
      let payload;
      try {
        ({ payload } = await jwtVerify(proof, EmbeddedJWK, { typ: TOKEN_TYPES.OFFLINE_PROOF, algorithms: ['ES256'] }));
      } catch {
        throw new TokenError('invalid_token', 'proof signature invalid');
      }
      const now = Date.now() / 1000;
      if (payload.htm !== 'POST' || payload.htu !== htu) throw new TokenError('invalid_token', 'proof is for another request');
      if (typeof payload.iat !== 'number' || Math.abs(now - payload.iat) > 60) throw new TokenError('invalid_token', 'proof too old');
      if (typeof payload.jti !== 'string' || !payload.jti || !seenJti(payload.jti, 120)) {
        throw new TokenError('invalid_token', 'proof replayed');
      }
    },
  };
}
