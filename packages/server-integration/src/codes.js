// One-time authorization codes (60 s, single use) and the signed login-request blob of the form.
// Both work across instances: codes live in Redis when configured, and the form blob is
// HMAC-signed with a key every instance of one customer server derives the same way.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/** In-memory code store; `take` is atomic within one process. */
export function createMemoryCodeStore() {
  /** @type {Map<string, { value: object, expires: number }>} */
  const codes = new Map();
  return {
    async put(code, value, ttlSeconds) {
      codes.set(code, { value, expires: Date.now() + ttlSeconds * 1000 });
      if (codes.size > 10_000) for (const [k, v] of codes) if (v.expires < Date.now()) codes.delete(k);
    },
    async take(code) {
      const entry = codes.get(code);
      codes.delete(code);
      return entry && entry.expires >= Date.now() ? entry.value : null;
    },
  };
}

export function createRedisCodeStore(redis, prefix) {
  return {
    async put(code, value, ttlSeconds) {
      await redis.set(`${prefix}:code:${code}`, JSON.stringify(value), { EX: ttlSeconds });
    },
    async take(code) {
      const raw = await redis.getDel(`${prefix}:code:${code}`);
      return raw ? JSON.parse(raw) : null;
    },
  };
}

export const newCode = () => randomBytes(32).toString('base64url');

/** Signs and verifies the pending authorization request carried by the login form. */
export function createRequestSigner(secret, ttlSeconds = 600) {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.from('auth-server login form'), Buffer.from('v1'), 32));
  const mac = (data) => createHmac('sha256', key).update(data).digest();
  return {
    sign(params) {
      const data = Buffer.from(JSON.stringify({ ...params, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
      return `${data}.${mac(data).toString('base64url')}`;
    },
    /** @returns {Record<string, string> | null} */
    verify(blob) {
      if (typeof blob !== 'string') return null;
      const [data, sig] = blob.split('.');
      if (!data || !sig) return null;
      const expected = mac(data);
      const given = Buffer.from(sig, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      try {
        const params = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        return params.exp >= Date.now() ? params : null;
      } catch {
        return null;
      }
    },
  };
}
