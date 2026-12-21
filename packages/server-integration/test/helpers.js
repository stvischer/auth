// Test harness: a fake license server, an auth server mounted on plain Node http, and helpers
// that act like a browser (login form) and like the client library (PKCE, offline key, proof).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';
import { createAuthServer } from '../src/index.js';
import { startFakeLicenseServer } from './fake-license-server.js';

export const SERVER_ID = '17271819-9f5c-4afb-b703-44dfafd90631';
export const AUDIENCE = 'http://customer-a.localhost';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 4000, interval = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

/** Options that make the timers fast enough for tests. */
export const FAST = {
  healthCheck: { intervalSeconds: 0.05, failuresToOffline: 3, successesToOnline: 2, timeoutMs: 500 },
  webSocket: { intervalSeconds: 30, authTimeoutSeconds: 10 },
  leaseFetchIntervalSeconds: 3600,
  jwksRefetchMinIntervalSeconds: 0.2,
};

/**
 * Starts the fake license server (unless given) and an auth server on a plain http server.
 * Pass `port` to restart on the same port, so the public URL (the offline tokens' issuer) stays the same.
 * Pass `mount` to serve the stack through a framework driver instead of plain `http` (see
 * `test/drivers.test.js`). It gets the `http.Server` and the auth instance and must serve the auth
 * endpoints, a guarded `GET /api/whoami` that returns the claims, 404 elsewhere, and the WebSocket.
 * @param {{ fake?: any, options?: object, stateDir?: string, logs?: string[], port?: number,
 *   mount?: (ctx: { server: import('node:http').Server, auth: any }) => Promise<(() => Promise<void>) | void> }} [opts]
 */
export async function startStack({ fake, options = {}, stateDir, logs = [], port: listenPort = 0, mount = mountPlainHttp } = {}) {
  fake ??= await startFakeLicenseServer();
  stateDir ??= await mkdtemp(path.join(os.tmpdir(), 'auth-state-'));
  const server = http.createServer();
  await new Promise((r) => server.listen(listenPort, '127.0.0.1', r));
  const port = server.address().port;
  const publicUrl = `http://customer-a.localhost:${port}`;
  const auth = await createAuthServer({
    serverId: SERVER_ID,
    issuer: fake.issuer,
    audience: AUDIENCE,
    publicUrl,
    clientId: 'customer-a',
    clientSecret: 'secret-a',
    stateDir,
    allowInsecureLocalhost: true,
    log: (...a) => logs.push(a.join(' ')),
    ...FAST,
    ...options,
    healthCheck: { ...FAST.healthCheck, ...options.healthCheck },
    webSocket: { ...FAST.webSocket, ...options.webSocket },
  });
  const unmount = await mount({ server, auth });
  const base = `http://127.0.0.1:${port}`;
  return {
    fake,
    auth,
    server,
    base,
    publicUrl,
    stateDir,
    logs,
    async stop({ keepFake = false } = {}) {
      await unmount?.();
      await auth.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      if (!keepFake) await fake.close();
    },
  };
}

/** The reference mount: the core on plain Node `http`, as the README shows it. */
export async function mountPlainHttp({ server, auth }) {
  server.on('request', async (req, res) => {
    if (await auth.handle(req, res)) return;
    if (req.url === '/api/whoami') {
      const r = await auth.verifyRequest(req);
      if (!r.ok) {
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
        return res.end(JSON.stringify(r.body));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(r.claims));
    }
    res.writeHead(404).end();
  });
  auth.attach(server, { path: '/auth/events' });
}

/** The client side of a login: PKCE pair and offline key. */
export async function newClient() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = await exportJWK(publicKey);
  const ofk = await calculateJwkThumbprint(jwk);
  return { verifier, challenge, privateKey, jwk, ofk };
}

export async function proof(client, htu, { iat = Math.floor(Date.now() / 1000), jti = randomUUID(), htm = 'POST' } = {}) {
  return new SignJWT({ htm, htu, jti, iat }).setProtectedHeader({ alg: 'ES256', typ: 'offline-proof+jwt', jwk: client.jwk }).sign(client.privateKey);
}

/** GET /auth/authorize and return the hidden fields of the form (or the response). */
export async function openForm(stack, client, { redirectUri = `${stack.publicUrl}/callback`, state = 'xyz', extra = {} } = {}) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: 'demo',
    redirect_uri: redirectUri,
    state,
    code_challenge: client.challenge,
    code_challenge_method: 'S256',
    ofk: client.ofk,
    ...extra,
  });
  const res = await fetch(`${stack.base}/auth/authorize?${q}`);
  const html = await res.text();
  const field = (name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
  return { status: res.status, html, requestId: field('request_id'), csrf: field('csrf') };
}

/** Submits the form. Returns { status, location, code, error, html }. */
export async function submitForm(stack, form, username, password, { headers = {} } = {}) {
  const res = await fetch(`${stack.base}/auth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ request_id: form.requestId, csrf: form.csrf, username, password }).toString(),
  });
  const location = res.headers.get('location');
  const params = location ? new URL(location).searchParams : null;
  return {
    status: res.status,
    location,
    code: params?.get('code') ?? null,
    error: params?.get('error') ?? null,
    state: params?.get('state') ?? null,
    html: location ? '' : await res.text(),
  };
}

export async function exchange(stack, client, code, { redirectUri = `${stack.publicUrl}/callback` } = {}) {
  const res = await fetch(`${stack.base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: client.verifier,
      redirect_uri: redirectUri,
      client_id: 'demo',
    }).toString(),
  });
  return { status: res.status, body: await res.json() };
}

/** Full login through the form. Returns { client, tokens }. */
export async function login(stack, username = 'alice@a.test', password = 'sandbox') {
  const client = await newClient();
  const form = await openForm(stack, client);
  const submitted = await submitForm(stack, form, username, password);
  if (!submitted.code) throw new Error(`login failed: ${submitted.status} ${submitted.error ?? submitted.html.slice(0, 300)}`);
  const { body } = await exchange(stack, client, submitted.code);
  return { client, tokens: body };
}

export async function api(stack, token, pathname = '/api/whoami') {
  const res = await fetch(`${stack.base}${pathname}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

export async function postJson(stack, pathname, body, headers = {}) {
  const res = await fetch(`${stack.base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function offlineToken(stack, client, accessToken, proofOpts) {
  return postJson(stack, '/auth/offline/token', {
    access_token: accessToken,
    proof: await proof(client, `${stack.publicUrl}/auth/offline/token`, proofOpts),
  });
}

/** Opens the session WebSocket and collects messages. */
export function connectWs(stack, { autoPong = true } = {}) {
  const ws = new WebSocket(`${stack.base.replace('http', 'ws')}/auth/events`, { autoPong });
  const messages = [];
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on('message', (d) => messages.push(JSON.parse(String(d))));
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    messages,
    closed,
    opened,
    async auth(token) {
      await opened;
      ws.send(JSON.stringify({ type: 'auth', access_token: token }));
    },
  };
}

/** Drives the auth server offline by taking the fake license server down. */
export async function goOffline(stack) {
  stack.fake.setDown(true);
  await waitFor(() => stack.auth.mode === 'offline');
}

export async function goOnline(stack) {
  stack.fake.setDown(false);
  await waitFor(() => stack.auth.mode === 'online');
}

/** Waits until the first lease was fetched. */
export const leaseReady = (stack) => waitFor(() => stack.auth.internals.lease.valid());
