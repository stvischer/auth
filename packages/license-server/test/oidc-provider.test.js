// Spec: oidc-provider (discovery, keys, customer clients, JWT access tokens, refresh rotation).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { rotateSigningKey } from '../src/keys.js';
import { createLicenseServer } from '../src/server.js';
import * as repo from '../src/repository.js';
import { migrate } from '../src/db/index.js';
import { hashClientSecret } from '../src/passwords.js';
import { decodeJwt, refresh, relayLogin, SERVER_A1, skipWithoutDb, startLicenseServer, syncRequest, tokenRequest } from './helpers.js';

describe('oidc-provider', { skip: skipWithoutDb }, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('discovery document is available', async () => {
    const res = await fetch(`${t.base}/.well-known/openid-configuration`);
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.issuer, t.base);
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint', 'revocation_endpoint']) {
      assert.ok(d[key], `${key} missing`);
    }
    assert.equal(d.backchannel_logout_supported, true);
    assert.equal(d.session_events_endpoint_path, '/auth/events');
    assert.ok(d.grant_types_supported.includes('urn:scope:grant-type:password-relay'));
  });

  test('JWKS publishes the ES256 signing key', async () => {
    const d = await (await fetch(`${t.base}/.well-known/openid-configuration`)).json();
    const jwks = await (await fetch(d.jwks_uri)).json();
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0].kty, 'EC');
    assert.equal(jwks.keys[0].crv, 'P-256');
    assert.equal(jwks.keys[0].d, undefined, 'private part must not be published');
  });

  test('customer client is refused at the authorization endpoint', async () => {
    const url = new URL(`${t.base}/auth`);
    url.search = new URLSearchParams({
      client_id: 'customer-a',
      response_type: 'code',
      scope: 'openid',
      redirect_uri: 'http://customer-a.localhost/callback',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
    }).toString();
    const res = await fetch(url, { redirect: 'manual' });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /html/);
    const html = await res.text();
    assert.match(html, /Login not available/);
    assert.doesNotMatch(html, /<input[^>]+password/i, 'no login form');
  });

  test('other grant types are refused for customer clients', async () => {
    const r = await tokenRequest(t.base, { grant_type: 'client_credentials' });
    assert.equal(r.status, 400);
    assert.ok(['unauthorized_client', 'unsupported_grant_type'].includes(r.body.error), r.body.error);
  });

  test('access token content', async () => {
    const r = await relayLogin(t.base, { ofk: 'A'.repeat(43) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const jwks = createLocalJWKSet(await (await fetch(`${t.base}/jwks`)).json());
    const { payload, protectedHeader } = await jwtVerify(r.body.access_token, jwks, {
      issuer: t.base,
      audience: 'http://customer-a.localhost',
    });
    assert.equal(protectedHeader.alg, 'ES256');
    assert.equal(protectedHeader.typ, 'at+jwt');
    for (const claim of ['iss', 'sub', 'aud', 'exp', 'iat', 'sid', 'customer_id', 'license_id', 'scope', 'auth_time', 'srv', 'ofk']) {
      assert.ok(payload[claim] !== undefined, `claim ${claim} missing`);
    }
    assert.equal(payload.exp - payload.iat, 300, 'default TTL 5 minutes');
    assert.equal(payload.srv, SERVER_A1);
    assert.equal(payload.customer_id, 'customer-a');
    const session = await repo.findSession(t.server.pool, payload.sid);
    assert.equal(session.status, 'active');
    const id = decodeJwt(r.body.id_token);
    assert.equal(id.sid, payload.sid);
    assert.equal(id.email, 'alice@a.test');
    assert.equal(typeof id.auth_time, 'number');
  });

  test('normal refresh rotates the refresh token', async () => {
    const login = await relayLogin(t.base);
    const r = await refresh(t.base, login.body.refresh_token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.notEqual(r.body.refresh_token, login.body.refresh_token);
    assert.equal(decodeJwt(r.body.access_token).sid, decodeJwt(login.body.access_token).sid);
    const again = await refresh(t.base, r.body.refresh_token);
    assert.equal(again.status, 200);
  });

  test('refresh token reuse returns invalid_grant and revokes the session', async () => {
    const login = await relayLogin(t.base);
    const sid = decodeJwt(login.body.access_token).sid;
    const first = await refresh(t.base, login.body.refresh_token);
    assert.equal(first.status, 200);
    const reuse = await refresh(t.base, login.body.refresh_token);
    assert.equal(reuse.status, 400);
    assert.equal(reuse.body.error, 'invalid_grant');
    // The rotated (current) token stops working too: the whole session is gone.
    const current = await refresh(t.base, first.body.refresh_token);
    assert.equal(current.body.error, 'invalid_grant');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await repo.findSession(t.server.pool, sid)).status, 'revoked');
  });

  test('refresh token without client credentials: invalid_client, token not rotated', async () => {
    const login = await relayLogin(t.base);
    const r = await refresh(t.base, login.body.refresh_token, { clientId: null });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'invalid_client');
    const wrongSecret = await refresh(t.base, login.body.refresh_token, { secret: 'nope' });
    assert.equal(wrongSecret.body.error, 'invalid_client');
    const ok = await refresh(t.base, login.body.refresh_token);
    assert.equal(ok.status, 200, 'the token still works with the right credentials');
  });

  test('refresh token of customer A is refused for customer B', async () => {
    const login = await relayLogin(t.base);
    const r = await refresh(t.base, login.body.refresh_token, { clientId: 'customer-b', secret: 'secret-b', serverId: '81fda9c0-bac3-41dc-b300-8031d3991d98' });
    assert.equal(r.body.error, 'invalid_grant');
  });

  test('client secrets are stored hashed; token and sync endpoints accept only the right secret', async () => {
    const [row] = await t.server.pool.query("SELECT client_secret FROM oauth_clients WHERE client_id = 'customer-a'");
    assert.match(row.client_secret, /^sha256:[0-9a-f]{64}$/);
    assert.ok(!row.client_secret.includes('secret-a'));
    assert.equal((await relayLogin(t.base)).status, 200);
    assert.equal((await relayLogin(t.base, {}, { secret: 'wrong' })).body.error, 'invalid_client');
    // The stored hash itself is not a valid secret.
    assert.equal((await relayLogin(t.base, {}, { secret: row.client_secret })).body.error, 'invalid_client');
    assert.equal((await syncRequest(t.base, 'GET', '/sync/lease')).status, 200);
    assert.equal((await syncRequest(t.base, 'GET', '/sync/lease', { secret: 'wrong' })).status, 401);
  });

  test('migration 2 hashes plain-text secrets left from before', async () => {
    await t.server.pool.query("UPDATE oauth_clients SET client_secret = 'secret-b' WHERE client_id = 'customer-b'");
    await t.server.pool.query('DELETE FROM schema_migrations WHERE version = 2');
    await migrate(t.server.pool);
    const [row] = await t.server.pool.query("SELECT client_secret FROM oauth_clients WHERE client_id = 'customer-b'");
    assert.equal(row.client_secret, hashClientSecret('secret-b'), 'SQL and Node produce the same hash');
    const [other] = await t.server.pool.query("SELECT client_secret FROM oauth_clients WHERE client_id = 'customer-a'");
    assert.equal(other.client_secret, hashClientSecret('secret-a'), 'already hashed rows are left alone');
  });

  test('/metrics is off without a token', async () => {
    const res = await fetch(`${t.base}/metrics`);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes('customer'));
  });

  test('/metrics requires the configured bearer token', async () => {
    const token = 'm'.repeat(40);
    const m = await startLicenseServer({ options: { metricsToken: token } });
    try {
      await relayLogin(m.base);
      const none = await fetch(`${m.base}/metrics`);
      assert.equal(none.status, 401);
      assert.match(none.headers.get('www-authenticate') ?? '', /^Bearer/);
      assert.equal((await fetch(`${m.base}/metrics`, { headers: { authorization: `Bearer ${token}x` } })).status, 401);
      const ok = await fetch(`${m.base}/metrics`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(ok.status, 200);
      assert.match(await ok.text(), /leases_issued_total|relay|server_clock_drift_ms|events_published_total/);
    } finally {
      await m.stop();
    }
  });

  test('configurable access-token TTL', async () => {
    const custom = await startLicenseServer({ options: { accessTokenTtlSeconds: 60 } });
    try {
      const r = await relayLogin(custom.base);
      const p = decodeJwt(r.body.access_token);
      assert.equal(p.exp - p.iat, 60);
      assert.equal(r.body.expires_in, 60);
    } finally {
      await custom.stop();
    }
  });
});

describe('key rotation', { skip: skipWithoutDb }, () => {
  test('JWKS contains the new and the previous key, and old tokens stay valid', async () => {
    const t = await startLicenseServer();
    try {
      const before = await relayLogin(t.base);
      const oldKid = JSON.parse(Buffer.from(before.body.access_token.split('.')[0], 'base64url')).kid;
      const newKid = await rotateSigningKey(t.keysDir, { overlapSeconds: 3600 });
      // Restart on the same database and keys directory.
      const { options } = t.server;
      await t.server.close();
      const restarted = await createLicenseServer({ ...options, runMigrations: false });
      const port = Number(new URL(t.base).port);
      await restarted.listen(port, '127.0.0.1');
      t.server = restarted;
      const jwks = await (await fetch(`${t.base}/jwks`)).json();
      assert.deepEqual(jwks.keys.map((k) => k.kid).sort(), [oldKid, newKid].sort());
      const after = await relayLogin(t.base, { username: 'bob@a.test' });
      assert.equal(JSON.parse(Buffer.from(after.body.access_token.split('.')[0], 'base64url')).kid, newKid);
      await jwtVerify(before.body.access_token, createLocalJWKSet(jwks), { issuer: t.base });
    } finally {
      await t.stop();
    }
  });
});
