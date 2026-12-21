// Unit tests that need no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandEnv } from '../src/admin.js';
import { optionsFromEnv, parseDuration } from '../src/cli.js';
import { assertSecureUrl, ConfigurationError, resolveOptions, DEFAULTS } from '../src/config.js';
import { loadSigningKeys, rotateSigningKey } from '../src/keys.js';
import { hashClientSecret, hashPassword, verifyClientSecret, verifyPassword } from '../src/passwords.js';
import { createRateLimiter } from '../src/rate-limit.js';
import { readServerId } from '../src/server-identity.js';
import { toUtcDatetime } from '../src/db/index.js';

test('argon2id hashes verify and differ per call', async () => {
  const a = await hashPassword('secret');
  const b = await hashPassword('secret');
  assert.match(a, /^\$argon2id\$/);
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('secret', a), true);
  assert.equal(await verifyPassword('wrong', a), false);
  assert.equal(await verifyPassword('secret', 'garbage'), false);
});

test('signing keys: created once, rotation keeps the previous key during the overlap', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keys-'));
  const first = await loadSigningKeys(dir, { overlapSeconds: 3600 });
  assert.equal(first.length, 1);
  assert.equal((await loadSigningKeys(dir, { overlapSeconds: 3600 }))[0].kid, first[0].kid);
  const kid = await rotateSigningKey(dir, { overlapSeconds: 3600 });
  const after = await loadSigningKeys(dir, { overlapSeconds: 3600 });
  assert.deepEqual(
    after.map((k) => k.kid),
    [kid, first[0].kid],
  );
  // With no overlap the retired key is dropped.
  const pruned = await loadSigningKeys(dir, { overlapSeconds: 0 });
  assert.deepEqual(
    pruned.map((k) => k.kid),
    [kid],
  );
  const stat = JSON.parse(await readFile(path.join(dir, 'keys.json'), 'utf8'));
  assert.equal(stat.keys.length, 1);
});

test('rate limiter: fixed window per key', () => {
  let now = 0;
  const rl = createRateLimiter({ now: () => now });
  const limit = { max: 2, windowSeconds: 10 };
  assert.equal(rl.hit('a', limit), true);
  assert.equal(rl.hit('a', limit), true);
  assert.equal(rl.hit('a', limit), false);
  assert.equal(rl.hit('b', limit), true);
  now = 10_000;
  assert.equal(rl.hit('a', limit), true);
});

test('durations', () => {
  assert.equal(parseDuration('600'), 600);
  assert.equal(parseDuration('10m'), 600);
  assert.equal(parseDuration('72h'), 259200);
  assert.equal(parseDuration('3d'), 259200);
  assert.throws(() => parseDuration('soon'));
});

test('seed placeholders are expanded from the environment', () => {
  const out = expandEnv({ $comment: 'x', a: '${A}/cb', list: ['${A}'], n: 1 }, { A: 'http://a' });
  assert.deepEqual(out, { a: 'http://a/cb', list: ['http://a'], n: 1 });
  assert.throws(() => expandEnv('${MISSING}', {}), /MISSING/);
});

test('http issuer only on *.localhost with the development flag', () => {
  assert.doesNotThrow(() => assertSecureUrl('issuer', 'https://license.example.com', false));
  assert.throws(() => assertSecureUrl('issuer', 'http://license.localhost', false), ConfigurationError);
  assert.doesNotThrow(() => assertSecureUrl('issuer', 'http://license.localhost', true));
  assert.throws(() => assertSecureUrl('issuer', 'http://license.example.com', true), /https/);
});

test('every timer has a documented default and can be overridden', () => {
  const o = resolveOptions({ issuer: 'https://x', databaseUrl: 'mariadb://x', keysDir: '/tmp', accessTokenTtlSeconds: 60, log: () => {} });
  assert.equal(o.accessTokenTtlSeconds, 60);
  assert.equal(o.defaultLeaseGraceSeconds, DEFAULTS.defaultLeaseGraceSeconds);
  assert.equal(DEFAULTS.accessTokenTtlSeconds, 300);
  assert.equal(DEFAULTS.defaultLeaseGraceSeconds, 72 * 3600);
  assert.throws(() => resolveOptions({ issuer: 'https://x', keysDir: '/tmp' }), /databaseUrl/);
});

test('X-Server-Id must be a UUID', () => {
  assert.throws(
    () => readServerId({}),
    (e) => e.status === 400,
  );
  assert.throws(
    () => readServerId({ 'x-server-id': 'customer-a' }),
    (e) => e.status === 400,
  );
  assert.equal(readServerId({ 'x-server-id': '17271819-9F5C-4afb-b703-44dfafd90631' }), '17271819-9f5c-4afb-b703-44dfafd90631');
});

test('dates are written as UTC', () => {
  assert.equal(toUtcDatetime(new Date('2026-03-29T01:30:00.123Z')), '2026-03-29 01:30:00.123');
});

test('client secrets: stored as sha256 hex, verified in constant time, plain text never matches', () => {
  const stored = hashClientSecret('s3cret-value');
  assert.match(stored, /^sha256:[0-9a-f]{64}$/);
  assert.equal(verifyClientSecret('s3cret-value', stored), true);
  assert.equal(verifyClientSecret('s3cret-valuE', stored), false);
  assert.equal(verifyClientSecret(stored, stored), false, 'the hash is not the secret');
  assert.equal(verifyClientSecret('s3cret-value', 's3cret-value'), false, 'a plain-text row never matches');
  assert.equal(verifyClientSecret(undefined, stored), false);
  assert.throws(() => hashClientSecret(''), TypeError);
});

test('metricsToken: optional, at least 32 characters, read from METRICS_TOKEN', () => {
  const base = { issuer: 'https://x', databaseUrl: 'mariadb://x', keysDir: '/tmp', log: () => {} };
  assert.equal(resolveOptions(base).metricsToken, undefined);
  assert.equal(resolveOptions({ ...base, metricsToken: 'a'.repeat(32) }).metricsToken, 'a'.repeat(32));
  assert.throws(() => resolveOptions({ ...base, metricsToken: 'short' }), ConfigurationError);
  const env = { ISSUER: 'https://x', DATABASE_URL: 'mariadb://x', KEYS_DIR: '/tmp' };
  assert.equal(optionsFromEnv({ ...env, METRICS_TOKEN: 'b'.repeat(40) }).metricsToken, 'b'.repeat(40));
  assert.equal('metricsToken' in optionsFromEnv({ ...env, METRICS_TOKEN: '' }), false);
});
