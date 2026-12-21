// Test fake for the assumed @stvischer/auth-server surface (customer-server design C4).
// Tokens are looked up by their literal value; no crypto. Keep it in step with app.mjs's typedef.

export const CLAIMS = {
  sub: 'alice',
  sid: 'S1',
  iss: 'http://license.localhost',
  srv: '7f1d2c3b-0000-4000-8000-00000000000a',
  exp: 2_000_000_000,
};

export const REJECTIONS = {
  missing: { ok: false, status: 401, headers: { 'www-authenticate': 'Bearer' }, body: { error: 'invalid_request' } },
  revoked: {
    ok: false,
    status: 401,
    headers: { 'www-authenticate': 'Bearer error="session_revoked"', 'x-fake': 'kept' },
    body: { error: 'session_revoked' },
  },
  invalid: {
    ok: false,
    status: 401,
    headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
    body: 'plain text body',
  },
};

export function createFakeAuth({ mode = 'online' } = {}) {
  const calls = { handle: [], attach: [], verifyRequest: 0, close: 0 };
  return {
    calls,
    mode,
    async handle(req, res) {
      const path = req.url.split('?')[0];
      calls.handle.push(`${req.method} ${path}`);
      if (path === '/auth/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode: this.mode, fake: true }));
        return true;
      }
      if (path === '/auth/authorize') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<form>fake login</form>');
        return true;
      }
      return false;
    },
    attach(server, options) {
      calls.attach.push(options.path);
      server.on('upgrade', (req, socket) => {
        if (req.url.split('?')[0] !== options.path) return;
        socket.end('HTTP/1.1 418 Fake WebSocket\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
    },
    async verifyRequest(req) {
      calls.verifyRequest += 1;
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (token === 'good') return { ok: true, claims: { ...CLAIMS, amr: undefined } };
      if (token === 'offline') {
        return { ok: true, claims: { sub: 'alice', sid: 'S2', iss: 'http://customer-a.localhost', amr: ['offline'], exp: 2_000_000_000 } };
      }
      if (token === 'revoked') return REJECTIONS.revoked;
      if (token === '') return REJECTIONS.missing;
      return REJECTIONS.invalid;
    },
    async close() {
      calls.close += 1;
    },
  };
}
