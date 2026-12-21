// Small helpers for the plain Node `http` endpoints.
import { BlockList, isIP } from 'node:net';

const MAX_BODY = 64 * 1024;

export class HttpError extends Error {
  constructor(status, error, description, headers = {}) {
    super(description ?? error);
    this.status = status;
    this.error = error;
    this.description = description;
    this.headers = headers;
  }
}

/**
 * A response as the core produces it, before any driver writes it out.
 * @typedef {{ status: number, headers: Record<string, string>, body: string | Buffer | null }} NeutralResponse
 */

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache' };
const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src * data:; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
};

/** @returns {NeutralResponse} */
export const jsonResponse = (status, body, headers = {}) => ({ status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });

/** @returns {NeutralResponse} */
export const htmlResponse = (status, html, headers = {}) => ({ status, headers: { ...HTML_HEADERS, ...headers }, body: html });

/** @returns {NeutralResponse} */
export const errorResponse = (error) =>
  jsonResponse(error.status, { error: error.error, ...(error.description && { error_description: error.description }) }, { ...error.headers });

/**
 * Writes a neutral response to a Node `ServerResponse`.
 * @param {import('node:http').ServerResponse} res
 * @param {NeutralResponse} response
 */
export function writeNodeResponse(res, { status, headers, body }) {
  res.writeHead(status, headers);
  res.end(body ?? undefined);
}

/**
 * Where a request body comes from: an unread stream, a buffer, or an object a framework parser
 * already produced (design D2).
 * @typedef {{ stream: AsyncIterable<Buffer | Uint8Array | string> } | { buffer: Buffer | Uint8Array } | { parsed: Record<string, any> } | { consumed: true } | null} BodySource
 */

export const MAX_BODY_BYTES = MAX_BODY;

/** Reads a stream into one Buffer, failing with 413 as soon as it passes the limit. */
async function collect(stream) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    size += buf.length;
    if (size > MAX_BODY) throw new HttpError(413, 'invalid_request', 'request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Reads a urlencoded or JSON body into a plain object.
 * @param {BodySource} source
 * @param {string} [contentType] the request's content-type header
 */
export async function readBody(source, contentType = '') {
  if (!source) return {};
  if ('consumed' in source) throw new HttpError(400, 'invalid_request', 'request body was consumed before the auth driver');
  if ('parsed' in source) return source.parsed && typeof source.parsed === 'object' ? source.parsed : {};
  let buffer;
  if ('buffer' in source) {
    buffer = Buffer.from(source.buffer.buffer, source.buffer.byteOffset, source.buffer.byteLength);
    if (buffer.length > MAX_BODY) throw new HttpError(413, 'invalid_request', 'request body too large');
  } else {
    buffer = await collect(source.stream);
  }
  const text = buffer.toString('utf8');
  const type = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!text) return {};
  if (type === 'application/json') {
    try {
      const value = JSON.parse(text);
      return value && typeof value === 'object' ? value : {};
    } catch {
      throw new HttpError(400, 'invalid_request', 'body must be JSON');
    }
  }
  if (type === 'application/x-www-form-urlencoded' || type === '') {
    return Object.fromEntries(new URLSearchParams(text));
  }
  throw new HttpError(415, 'invalid_request', `unsupported content type ${type}`);
}

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** IPv4-mapped IPv6 (`::ffff:10.0.0.1`) as plain IPv4; anything that isn't an IP address as null. */
export function normalizeIp(value) {
  const ip = String(value ?? '').trim();
  const plain = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? ip;
  return isIP(plain) ? plain : null;
}

/**
 * The `trustedProxies` option as a BlockList: IP addresses, CIDR ranges (`10.0.0.0/8`, `fd00::/8`)
 * and `loopback`. Throws a TypeError naming the first invalid entry.
 * @param {string[]} entries
 */
export function createTrustedProxies(entries = []) {
  const list = new BlockList();
  for (const entry of entries) {
    const value = String(entry).trim();
    if (value === 'loopback') {
      list.addSubnet('127.0.0.0', 8, 'ipv4');
      list.addAddress('::1', 'ipv6');
      continue;
    }
    const [address, bits, extra] = value.split('/');
    const ip = normalizeIp(address);
    const family = ip && isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    const prefix = Number(bits);
    if (!ip || extra !== undefined || (bits !== undefined && (!/^\d+$/.test(bits) || prefix > (family === 'ipv6' ? 128 : 32)))) {
      throw new TypeError(`"${value}" is not an IP address, a CIDR range or "loopback"`);
    }
    if (bits === undefined) list.addAddress(ip, family);
    else list.addSubnet(ip, prefix, family);
  }
  return list;
}

const trusts = (list, ip) => list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/**
 * The client's IP address, for rate limiting.
 *
 * X-Forwarded-For is client-controlled except for the entries that trusted proxies appended. It is
 * only read when the connection comes from a trusted proxy; then the hops are walked from the right
 * and the first address that isn't a trusted proxy is the client. Without trusted proxies the header
 * is ignored, so a client can't pick a fresh address for every request.
 * @param {{ remoteAddress?: string | null, headers: Record<string, string | string[] | undefined> }} req
 * @param {BlockList} [trustedProxies]
 * @returns {string}
 */
export function clientIp(req, trustedProxies) {
  const remote = normalizeIp(req.remoteAddress);
  if (!remote) return 'unknown';
  if (!trustedProxies || !trusts(trustedProxies, remote)) return remote;
  const raw = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(raw) ? raw.join(',') : (raw ?? ''))
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  let client = remote;
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = normalizeIp(hops[i]);
    // A malformed entry ends the walk: the request counts for the last address we could trust.
    if (!hop) break;
    client = hop;
    if (!trusts(trustedProxies, hop)) break;
  }
  return client;
}

/** The token of an `Authorization: Bearer …` header value, or null. */
export function bearerToken(value) {
  const h = typeof value === 'string' ? value : '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

export const bearer = (req) => bearerToken(req.headers?.authorization);

/** WWW-Authenticate value for a resource-server error (RFC 6750). */
export const bearerChallenge = (error, description) =>
  `Bearer error="${error}"${description ? `, error_description="${String(description).replace(/["\\]/g, '')}"` : ''}`;
