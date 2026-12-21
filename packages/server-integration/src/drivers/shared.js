// Pieces every framework driver shares (design D2–D5 of the http-drivers change). Drivers import
// nothing from their framework: they only follow its calling convention.
import { jsonResponse } from '../http-util.js';

/** @typedef {Awaited<ReturnType<typeof import('../auth-server.js').createAuthServer>>} AuthServer */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Buffer.isBuffer(value) && !ArrayBuffer.isView(value);

/**
 * Picks the body source of a Node request (design D2): the raw stream while nobody has read it, a
 * framework parser's result once the stream was consumed, and otherwise `consumed`, which the core
 * answers with 400 instead of treating the body as empty.
 * @param {import('node:http').IncomingMessage} req
 * @param {unknown} parsed what the framework put on its request (`req.body`, `ctx.request.body`)
 * @returns {import('../http-util.js').BodySource}
 */
export function nodeBodySource(req, parsed) {
  if (Buffer.isBuffer(parsed)) return { buffer: parsed };
  if (!req.readableEnded) return { stream: req };
  if (isPlainObject(parsed)) return { parsed: /** @type {Record<string, any>} */ (parsed) };
  return { consumed: true };
}

/**
 * The checks every driver runs: validated auth instance, the rejection response of a failed token
 * check, and a one-time log line when a request body was drained before the driver saw it.
 * @param {AuthServer} auth
 * @param {string} driver
 */
export function createDriverKit(auth, driver) {
  if (!auth || typeof auth.dispatch !== 'function' || typeof auth.verifyAuthorization !== 'function') {
    throw new TypeError(`${driver}: pass the instance returned by createAuthServer()`);
  }
  const log = auth.internals?.log ?? (() => {});
  let warnedConsumed = false;
  return {
    /** The core's rejection as a response, unchanged: status, challenge header and JSON body. */
    rejection: (result) => jsonResponse(result.status, result.body, result.headers),
    /** Logs once when an auth request failed because its body had been consumed. */
    noteResponse(source, response) {
      if (!warnedConsumed && source && 'consumed' in source && response?.status === 400) {
        warnedConsumed = true;
        log(`${driver}: an auth request body was read by other middleware before the driver. Mount the driver before body parsers.`);
      }
    },
    /** Mounts the session events WebSocket on a Node http.Server. */
    attach: (server, opts) => auth.attach(server, opts),
  };
}
