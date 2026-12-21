// Static files for the demo app and the client library (design C6).
// Read from disk on every request with Cache-Control: no-store, so edits show on reload.
// Anything that could leave the root answers "not found" (the caller sends 404), never 403.
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Maps a raw (still percent-encoded) URL path below a mount point to path segments,
 * or returns null if the path is unsafe: undecodable, backslashes, NUL, `.`/`..`, dotfiles.
 * @param {string} rawPath
 */
function toSegments(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  const segments = decoded.split('/').filter((s) => s !== '');
  if (segments.some((s) => s.startsWith('.'))) return null; // covers ".", ".." and dotfiles
  if (decoded === '' || decoded.endsWith('/')) segments.push('index.html');
  return segments;
}

/**
 * Creates a handler serving files below `root`.
 * The handler resolves to true when it answered, false when the caller should send 404.
 * @param {string} root
 */
export function createStaticHandler(root) {
  let realRootPromise;

  return async function serveStatic(req, res, rawPath) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const segments = toSegments(rawPath);
    if (!segments) return false;

    realRootPromise ??= realpath(root);
    let realRoot, file;
    try {
      realRoot = await realRootPromise;
      // realpath also resolves symlinks, so a link pointing outside the root is caught below.
      file = await realpath(path.join(realRoot, ...segments));
      if (!file.startsWith(realRoot + path.sep)) return false;
      if (!(await stat(file)).isFile()) return false; // no directory listings
    } catch {
      realRootPromise = undefined; // the root may appear later (e.g. demo app created after start)
      return false;
    }

    let body;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };
}
