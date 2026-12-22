// The neutral request the core works on (design D1 of the http-drivers change). Drivers build one
// from their framework's request, call `dispatch` and write the neutral response back.

/**
 * @typedef {{
 *   method: string,
 *   path: string,
 *   query: URLSearchParams,
 *   headers: Record<string, string | undefined>,
 *   remoteAddress: string | null,
 *   body: import('./http-util.js').BodySource,
 * }} NeutralRequest
 */

/** Lower-cases header names and joins repeated headers, except X-Forwarded-For, which stays a list. */
export function normalizeHeaders(headers) {
  /** @type {Record<string, any>} */
  const out = {};
  const entries = typeof headers?.entries === 'function' && !(headers instanceof Map) ? [...headers.entries()] : Object.entries(headers ?? {});
  for (const [name, value] of entries) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    out[key] = Array.isArray(value) && key !== 'x-forwarded-for' ? value.join(', ') : value;
  }
  return out;
}

/**
 * @param {string} method
 * @param {string} url path and query, or an absolute URL
 * @param {Record<string, any> | Headers} headers
 * @param {string | null | undefined} remoteAddress
 * @param {import('./http-util.js').BodySource} body
 * @returns {NeutralRequest}
 */
export function neutralRequest(method, url, headers, remoteAddress, body) {
  const parsed = new URL(url || '/', 'http://local');
  return {
    method: String(method ?? 'GET').toUpperCase(),
    path: parsed.pathname,
    query: parsed.searchParams,
    headers: normalizeHeaders(headers),
    remoteAddress: remoteAddress ?? null,
    body,
  };
}

/**
 * A neutral request from a Node `IncomingMessage`. The client IP always comes from the socket,
 * never from a framework's `req.ip` (design D3).
 * @param {import('node:http').IncomingMessage} req
 * @param {import('./http-util.js').BodySource} body
 * @param {string} [url] the full original URL, when a framework rewrote `req.url`
 */
export const fromNodeRequest = (req, body, url = req.url) => neutralRequest(req.method, url, req.headers, req.socket?.remoteAddress, body);
