// Browser test harness: a customer server (real @stvischer/auth-server on plain Node http) that also
// serves @stvischer/auth-client's ES modules and a tiny app page, a license server (the fake from the
// auth-server tests, or the real one for E2E), and headless Chromium through Playwright.
import { readFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createAuthServer } from '@stvischer/auth-server';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLIENT_SRC = path.join(ROOT, 'packages/client/src');
export const SERVER_ID = '5b0c6a2e-41a8-4c5e-9d0f-6f3c8a1b2d47';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 8000, interval = 25, what = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`waitFor timed out: ${what}`);
    await sleep(interval);
  }
}

/** The app page: one auth client per tab, every event logged into window.log. */
function appPage(clientOptions) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>app</title></head><body>
<pre id="out"></pre>
<script type="module">
import { createAuthClient } from '/client/index.js';
const client = createAuthClient({
  serverUrl: location.origin,
  clientId: 'customer-a',
  redirectUri: location.origin + '/callback',
  ...${JSON.stringify(clientOptions)},
});
window.client = client;
window.log = [];
client.events.on('*', (payload, name) => {
  window.log.push([name, JSON.parse(JSON.stringify(payload, (k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v)))]);
});
try {
  if (client.isRedirectCallback()) {
    await client.handleRedirectCallback();
    history.replaceState(null, '', '/');
  }
  await client.ready;
} catch (error) {
  window.loginError = { name: error.name, code: error.code, message: error.message };
}
window.appReady = true;
</script></body></html>`;
}

/**
 * @param {{ licenseServer: { issuer: string }, clientSecret?: string, clientId?: string,
 *   authOptions?: object, clientOptions?: object }} opts
 */
export async function startCustomerServer({
  licenseServer,
  clientId = 'customer-a',
  clientSecret = 'secret-a',
  authOptions = {},
  clientOptions = {},
  stateDir,
  port: wantedPort = 0,
}) {
  stateDir ??= await mkdtemp(path.join(os.tmpdir(), 'auth-browser-'));
  const server = http.createServer();
  await new Promise((r) => server.listen(wantedPort, '127.0.0.1', r));
  const port = server.address().port;
  const publicUrl = `http://customer-a.localhost:${port}`;
  const logs = [];
  const auth = await createAuthServer({
    serverId: SERVER_ID,
    issuer: licenseServer.issuer,
    audience: 'http://customer-a.localhost',
    publicUrl,
    clientId,
    clientSecret,
    stateDir,
    allowInsecureLocalhost: true,
    log: (...a) => logs.push(a.join(' ')),
    healthCheck: { intervalSeconds: 0.1, failuresToOffline: 2, successesToOnline: 2, timeoutMs: 500 },
    jwksRefetchMinIntervalSeconds: 0.2,
    ...authOptions,
  });
  const rejected = new Set(); // access tokens /api/whoami treats as expired (test hook)
  const apiCalls = [];
  server.on('request', async (req, res) => {
    try {
      if (await auth.handle(req, res)) return;
      const url = new URL(req.url, 'http://x');
      if (url.pathname.startsWith('/client/')) {
        const file = path.join(CLIENT_SRC, path.normalize(url.pathname.slice('/client/'.length)));
        if (!file.startsWith(CLIENT_SRC)) return res.writeHead(404).end();
        const body = await readFile(file).catch(() => null);
        if (!body) return res.writeHead(404).end();
        return res.writeHead(200, { 'content-type': 'text/javascript' }).end(body);
      }
      if (url.pathname === '/' || url.pathname === '/callback') {
        return res.writeHead(200, { 'content-type': 'text/html' }).end(appPage(clientOptions));
      }
      if (url.pathname === '/api/whoami') {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
        apiCalls.push(token);
        if (token && rejected.has(token)) {
          res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer error="invalid_token"' });
          return res.end(JSON.stringify({ error: 'invalid_token' }));
        }
        const r = await auth.verifyRequest(req);
        if (!r.ok) {
          res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
          return res.end(JSON.stringify(r.body));
        }
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r.claims));
      }
      res.writeHead(404).end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    }
  });
  auth.attach(server, { path: '/auth/events' });
  return {
    auth,
    server,
    port,
    publicUrl,
    base: `http://127.0.0.1:${port}`,
    logs,
    rejected,
    apiCalls,
    stateDir,
    async stop() {
      await auth.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

export async function launchBrowser() {
  return chromium.launch({ args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
}

/** Opens the app in a new tab of `context` and waits until its client is ready. */
export async function openTab(context, customer, { path: p = '/', init } = {}) {
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  if (init) await page.addInitScript(init);
  await page.goto(`${customer.publicUrl}${p}`);
  await page.waitForFunction(() => window.appReady === true);
  return page;
}

/** Starts login() in the tab: the browser goes to the form, which is filled and submitted. */
export async function loginInTab(page, { username = 'alice@a.test', password = 'sandbox' } = {}) {
  await page.evaluate(() => {
    window.client.login();
  });
  await page.waitForURL(/\/auth\/authorize/);
  await page.fill('#username', username);
  await page.fill('#password', password);
  await Promise.all([page.waitForURL(/\/(\?|$)|\/callback/), page.click('button[type=submit], input[type=submit]')]);
  await page.waitForFunction(() => window.appReady === true && (window.client.isAuthenticated || window.loginError));
  const error = await page.evaluate(() => window.loginError ?? null);
  if (error) throw new Error(`login failed in the browser: ${JSON.stringify(error)}`);
}

export const events = (page, name) => page.evaluate((n) => window.log.filter(([e]) => e === n).map(([, p]) => p), name);
export const tabState = (page) =>
  page.evaluate(() => ({ authenticated: window.client.isAuthenticated, sid: window.client.sid, leader: window.client.isLeader, mode: window.client.mode }));
