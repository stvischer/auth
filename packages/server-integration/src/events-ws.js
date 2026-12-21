// Session events WebSocket at /auth/events (design D7, spec session-events):
// first-message auth within 10 s, subscription by sid, ping/pong, session.revoked + close 4001,
// immediate revoke for a dead sid, mode notifications to everyone.
import { WebSocketServer } from 'ws';
import { CLOSE_CODES, WS_MESSAGES } from './protocol.js';

/**
 * @param {{
 *   options: ReturnType<typeof import('./config.js').resolveOptions>,
 *   authenticate: (token: string) => Promise<{ ok: boolean, claims?: Record<string, any>, revoked?: string, sid?: string }>,
 *   getMode: () => string,
 *   log: Function,
 * }} deps
 */
export function createEventsHub({ options, authenticate, getMode, log }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  /** @type {Map<string, Set<import('ws').WebSocket>>} */
  const bySid = new Map();
  const { intervalSeconds, authTimeoutSeconds } = options.webSocket;
  /** Every accepted connection, including those another WebSocket server handed over (accept). */
  const clients = new Set();

  const send = (ws, message) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };

  function unsubscribe(ws) {
    const set = ws.sid && bySid.get(ws.sid);
    if (set) {
      set.delete(ws);
      if (set.size === 0) bySid.delete(ws.sid);
    }
  }

  /**
   * Takes over one connection: first-message auth, subscription, liveness. Used for upgrades through
   * attach() and for sockets that another WebSocket server (e.g. @fastify/websocket) accepted.
   * @param {import('ws').WebSocket} ws
   */
  function accept(ws) {
    clients.add(ws);
    ws.missedPongs = 0;
    ws.on('pong', () => {
      ws.missedPongs = 0;
    });
    const authTimer = setTimeout(() => ws.close(CLOSE_CODES.UNAUTHORIZED, 'authentication timeout'), authTimeoutSeconds * 1000);
    ws.once('close', () => {
      clearTimeout(authTimer);
      clients.delete(ws);
      unsubscribe(ws);
    });
    ws.on('error', () => {});
    ws.on('message', async (data) => {
      if (ws.sid || ws.authenticating) return; // only the first message counts; later ones are ignored
      ws.authenticating = true;
      clearTimeout(authTimer);
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return ws.close(CLOSE_CODES.UNAUTHORIZED, 'invalid message');
      }
      if (msg?.type !== WS_MESSAGES.AUTH || typeof msg.access_token !== 'string') {
        return ws.close(CLOSE_CODES.UNAUTHORIZED, 'auth message expected');
      }
      let result;
      try {
        result = await authenticate(msg.access_token);
      } catch (error) {
        log('websocket auth failed', error.message);
        return ws.close(CLOSE_CODES.UNAUTHORIZED, 'authentication failed');
      }
      if (ws.readyState !== ws.OPEN) return;
      if (!result.ok) {
        if (result.revoked) {
          send(ws, { type: WS_MESSAGES.SESSION_REVOKED, sid: result.sid, reason: result.revoked });
          return ws.close(CLOSE_CODES.REVOKED, 'session revoked');
        }
        return ws.close(CLOSE_CODES.UNAUTHORIZED, 'invalid token');
      }
      ws.sid = result.claims.sid;
      ws.sub = result.claims.sub;
      if (!bySid.has(ws.sid)) bySid.set(ws.sid, new Set());
      bySid.get(ws.sid).add(ws);
      send(ws, { type: WS_MESSAGES.SUBSCRIBED, sid: ws.sid, mode: getMode() });
    });
  }
  wss.on('connection', (ws) => accept(ws));

  // Liveness: ping every interval, terminate after two missed pongs.
  const pinger = setInterval(() => {
    for (const ws of clients) {
      if (ws.missedPongs >= 2) {
        ws.terminate();
        continue;
      }
      ws.missedPongs += 1;
      try {
        ws.ping();
      } catch {}
    }
  }, intervalSeconds * 1000);
  pinger.unref?.();

  return {
    accept,
    /** Mounts the endpoint on an http.Server's upgrade event. */
    attach(server, { path = '/auth/events' } = {}) {
      server.on('upgrade', (req, socket, head) => {
        if ((req.url ?? '').split('?')[0] !== path) return;
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      });
    },
    /** Sends session.revoked to this instance's connections of `sid` and closes them with 4001. */
    revoke(sid, reason) {
      const set = bySid.get(sid);
      if (!set) return 0;
      for (const ws of set) {
        send(ws, { type: WS_MESSAGES.SESSION_REVOKED, sid, reason });
        ws.close(CLOSE_CODES.REVOKED, 'session revoked');
      }
      bySid.delete(sid);
      return set.size;
    },
    /** Sends a message to the connections of one session without closing them. */
    notify(sid, message) {
      for (const ws of bySid.get(sid) ?? []) send(ws, message);
    },
    broadcastMode(mode) {
      for (const ws of clients) if (ws.sid) send(ws, { type: WS_MESSAGES.MODE, mode });
    },
    connectionCount(sid) {
      return sid ? (bySid.get(sid)?.size ?? 0) : clients.size;
    },
    async close() {
      clearInterval(pinger);
      for (const ws of clients) ws.close(1001, 'server shutting down');
      await new Promise((resolve) => wss.close(() => resolve(undefined)));
      for (const ws of clients) ws.terminate();
    },
  };
}
