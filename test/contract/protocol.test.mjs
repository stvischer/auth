// Contract test (task 10.8): the three packages agree on the protocol constants and message
// shapes described in docs/protocol.md. Each package keeps its own copy of protocol.js (design D1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as clientPkg from '@stvischer/auth-client';
import * as serverPkg from '@stvischer/auth-server';
import * as licensePkg from '@stvischer/license-server';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const copies = {
  '@stvischer/license-server': licensePkg.protocol,
  '@stvischer/auth-server': serverPkg.protocol,
  '@stvischer/auth-client': clientPkg.protocol,
};

/** Plain-data view of a protocol module (functions are compared by their output). */
const snapshot = (mod) =>
  Object.fromEntries(
    Object.keys(mod)
      .sort()
      .map((k) => [k, typeof mod[k] === 'function' ? mod[k]('example-client') : mod[k]]),
  );

test('every package exposes its protocol module and package name', () => {
  assert.equal(clientPkg.packageName, '@stvischer/auth-client');
  assert.equal(serverPkg.packageName, '@stvischer/auth-server');
  assert.equal(licensePkg.protocol && typeof licensePkg.protocol, 'object');
  for (const [name, mod] of Object.entries(copies)) assert.ok(mod?.PROTOCOL_VERSION, `${name} exports protocol`);
});

test('the three protocol copies are identical', () => {
  const [first, ...rest] = Object.entries(copies);
  for (const [name, mod] of rest) {
    assert.deepEqual(snapshot(mod), snapshot(first[1]), `${name} differs from ${first[0]}`);
  }
});

test('the protocol source files are byte-identical', async () => {
  const files = await Promise.all(
    ['license-server', 'server-integration', 'client'].map((p) => readFile(path.join(ROOT, 'packages', p, 'src/protocol.js'), 'utf8')),
  );
  assert.equal(files[1], files[0]);
  assert.equal(files[2], files[0]);
});

test('docs/protocol.md documents every constant value', async () => {
  const doc = await readFile(path.join(ROOT, 'docs/protocol.md'), 'utf8');
  const p = clientPkg.protocol;
  const values = [
    p.SERVER_ID_HEADER,
    p.SERVER_TIME_HEADER,
    p.PASSWORD_RELAY_GRANT,
    p.AMR_OFFLINE,
    p.BACKCHANNEL_LOGOUT_EVENT,
    ...Object.values(p.CLAIMS),
    ...Object.values(p.REVOCATION_REASONS),
    ...Object.values(p.ERRORS),
    ...Object.values(p.WS_MESSAGES),
    ...Object.values(p.CLOSE_CODES).map(String),
    ...Object.values(p.MODES),
    ...Object.values(p.TOKEN_TYPES),
    ...Object.values(p.CUSTOMER_SERVER_PATHS),
    ...Object.values(p.LICENSE_SERVER_PATHS),
    ...p.CLIENT_EVENTS,
    ...p.TAB_MESSAGES,
  ];
  const lower = doc.toLowerCase();
  const missing = values.filter((v) => !lower.includes(String(v).toLowerCase()));
  assert.deepEqual(missing, [], `not documented in docs/protocol.md: ${missing.join(', ')}`);
  const names = p.tabNames('<clientId>');
  for (const n of Object.values(names)) assert.ok(doc.includes(n), `tab name ${n} documented`);
});

test('the client emits only the documented events and tab messages', async () => {
  const src = await readFile(path.join(ROOT, 'packages/client/src/client.js'), 'utf8');
  const emitted = new Set([...src.matchAll(/events\.emit\('([^']+)'/g)].map((m) => m[1]));
  const ended = new Set([...src.matchAll(/#end\('([^']+)'/g)].map((m) => m[1]));
  for (const e of [...emitted, ...ended]) assert.ok(clientPkg.protocol.CLIENT_EVENTS.includes(e), `undocumented event ${e}`);
  const posted = new Set([...src.matchAll(/#post\(\{ type: '([^']+)'/g)].map((m) => m[1]));
  for (const t of posted) assert.ok(clientPkg.protocol.TAB_MESSAGES.includes(t), `undocumented tab message ${t}`);
});

test('the auth server serves the paths the client calls', async () => {
  const src = await readFile(path.join(ROOT, 'packages/server-integration/src/auth-server.js'), 'utf8');
  for (const key of ['AUTHORIZE', 'TOKEN', 'OFFLINE_TOKEN', 'LOGOUT', 'STATUS', 'BACKCHANNEL_LOGOUT']) {
    assert.ok(src.includes(`PATHS.${key}`), `auth-server routes ${key}`);
  }
});

// Live shapes: a relay login at the real license server carries the documented claims and the
// customer server accepts them; the WebSocket answers with the documented messages.
test(
  'live: token claims, discovery, WebSocket subscribed and session.revoked shapes',
  { skip: process.env.TEST_DATABASE_URL ? false : 'TEST_DATABASE_URL not set' },
  async () => {
    const { startE2E, waitFor } = await import('../e2e/harness.mjs');
    const env = await startE2E();
    try {
      const p = clientPkg.protocol;
      const discovery = await (await fetch(`${env.issuer}/.well-known/openid-configuration`)).json();
      assert.ok(discovery.grant_types_supported.includes(p.PASSWORD_RELAY_GRANT));
      assert.equal(discovery.session_events_endpoint_path, p.CUSTOMER_SERVER_PATHS.EVENTS);

      const client = env.client();
      await client.login();
      const token = await client.getAccessToken();
      const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      assert.equal(header.typ, p.TOKEN_TYPES.ACCESS);
      for (const c of ['SESSION_ID', 'SERVER_ID', 'OFFLINE_KEY', 'CUSTOMER_ID', 'LICENSE_ID', 'AUTH_TIME']) {
        assert.ok(claims[p.CLAIMS[c]] !== undefined, `access token has ${p.CLAIMS[c]}`);
      }

      const ws = new WebSocket(`${env.customer.base.replace('http', 'ws')}${p.CUSTOMER_SERVER_PATHS.EVENTS}`);
      const messages = [];
      const closed = new Promise((r) => ws.addEventListener('close', (e) => r(e.code)));
      ws.addEventListener('message', (e) => messages.push(JSON.parse(e.data)));
      await new Promise((r) => ws.addEventListener('open', r));
      ws.send(JSON.stringify({ type: p.WS_MESSAGES.AUTH, access_token: token }));
      await waitFor(() => messages.length === 1);
      assert.deepEqual(messages[0], { type: p.WS_MESSAGES.SUBSCRIBED, sid: claims.sid, mode: p.MODES.ONLINE });

      await env.client().login(); // supersedes
      assert.equal(await closed, p.CLOSE_CODES.REVOKED);
      assert.deepEqual(messages.at(-1), { type: p.WS_MESSAGES.SESSION_REVOKED, sid: claims.sid, reason: p.REVOCATION_REASONS.SUPERSEDED });
    } finally {
      await env.stop();
    }
  },
);
