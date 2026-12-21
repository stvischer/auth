import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkStateDir, ConfigError, describeConfig, loadConfig } from '../config.mjs';

const BASE = {
  SERVER_ID: '7F1D2C3B-0000-4000-8000-00000000000A',
  ISSUER_URL: 'http://license.localhost',
  PUBLIC_URL: 'http://customer-a.localhost:8080/',
  CLIENT_ID: 'customer-a',
  CLIENT_SECRET: 'SANDBOX_ONLY_client_secret_customer_a',
  INSTANCE: 'customer-a',
  STATE_DIR: '/state',
};

function problemsOf(env) {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail('expected a ConfigError');
}

test('minimal environment resolves to auth-server options', () => {
  const config = loadConfig(BASE);
  assert.equal(config.auth.serverId, '7f1d2c3b-0000-4000-8000-00000000000a');
  assert.equal(config.auth.issuer, 'http://license.localhost');
  assert.equal(config.auth.clientId, 'customer-a');
  assert.equal(config.auth.allowInsecureLocalhost, true);
  assert.equal(config.auth.offlineLogin, false);
  assert.equal(config.server.port, 3000);
  assert.equal(config.server.instance, 'customer-a');
  assert.equal('offlineTokenTtlSeconds' in config.auth, false, 'unset timings are left to the package defaults');
});

test('audience is the origin of PUBLIC_URL', () => {
  assert.equal(loadConfig(BASE).auth.audience, 'http://customer-a.localhost:8080');
  assert.equal(loadConfig({ ...BASE, PUBLIC_URL: 'http://customer-b.localhost/' }).auth.audience, 'http://customer-b.localhost');
});

test('TRUSTED_PROXIES is a comma-separated list; unset leaves the package default (none)', () => {
  assert.deepEqual(loadConfig({ ...BASE, TRUSTED_PROXIES: '10.231.0.0/24, loopback,' }).auth.trustedProxies, ['10.231.0.0/24', 'loopback']);
  assert.equal(loadConfig(BASE).auth.trustedProxies, undefined);
});

test('missing ISSUER_URL is named', () => {
  const { ISSUER_URL, ...env } = BASE;
  assert.deepEqual(problemsOf(env), ['ISSUER_URL is required but not set']);
});

test('missing SERVER_ID is named', () => {
  assert.deepEqual(problemsOf({ ...BASE, SERVER_ID: '' }), ['SERVER_ID is required but not set']);
});

test('malformed SERVER_ID is named and must be a UUID', () => {
  const [problem] = problemsOf({ ...BASE, SERVER_ID: 'customer-a' });
  assert.match(problem, /^SERVER_ID must be a UUID/);
});

test('offline login without a store key is refused', () => {
  assert.deepEqual(problemsOf({ ...BASE, OFFLINE_LOGIN: 'true' }), ['OFFLINE_STORE_KEY is required when OFFLINE_LOGIN=true']);
  const config = loadConfig({ ...BASE, OFFLINE_LOGIN: 'true', OFFLINE_STORE_KEY: 'k' });
  assert.equal(config.auth.offlineLogin, true);
});

test('malformed OFFLINE_LOGIN and timing values are named', () => {
  const problems = problemsOf({ ...BASE, OFFLINE_LOGIN: 'yes', HEALTH_CHECK_INTERVAL_S: '3s', PORT: '99999' });
  assert.equal(problems.length, 3);
  assert.match(problems.join('\n'), /PORT must be a port number/);
  assert.match(problems.join('\n'), /OFFLINE_LOGIN must be "true" or "false"/);
  assert.match(problems.join('\n'), /HEALTH_CHECK_INTERVAL_S must be a positive whole number/);
});

test('timing values from the profile map to nested options', () => {
  const config = loadConfig({
    ...BASE,
    HEALTH_CHECK_INTERVAL_S: '3',
    HEALTH_CHECK_FAILURES_TO_OFFLINE: '3',
    HEALTH_CHECK_SUCCESSES_TO_ONLINE: '2',
    OFFLINE_SESSION_MAX_AGE_S: '1800',
    REAUTH_GRACE_S: '30',
  });
  assert.deepEqual(config.auth.healthCheck, { intervalSeconds: 3, failuresToOffline: 3, successesToOnline: 2 });
  assert.equal(config.auth.offlineSessionMaxAgeSeconds, 1800);
  assert.equal(config.auth.reauthGraceSeconds, 30);
});

test('all problems are reported at once', () => {
  assert.equal(problemsOf({}).length, 7);
});

test('describeConfig masks secrets and shows the rest', () => {
  const config = loadConfig({ ...BASE, OFFLINE_LOGIN: 'true', OFFLINE_STORE_KEY: 'SANDBOX_ONLY_key', REDIS_URL: 'redis://u:p@redis' });
  const described = describeConfig(config);
  const text = JSON.stringify(described);
  assert.equal(described.variables.CLIENT_SECRET, '***');
  assert.equal(described.variables.OFFLINE_STORE_KEY, '***');
  assert.equal(described.variables.REDIS_URL, '***');
  assert.equal(described.variables.ISSUER_URL, 'http://license.localhost');
  assert.equal(described.variables.SERVER_ID, BASE.SERVER_ID);
  assert.equal(described.audience, 'http://customer-a.localhost:8080');
  assert.ok(!text.includes('SANDBOX_ONLY_client_secret') && !text.includes('SANDBOX_ONLY_key') && !text.includes('u:p'));
});

test('checkStateDir accepts a writable directory and names STATE_DIR otherwise', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'customer-server-'));
  try {
    await checkStateDir(path.join(dir, 'state'));
    const file = path.join(dir, 'not-a-dir');
    await writeFile(file, '');
    await assert.rejects(checkStateDir(file), (error) => error instanceof ConfigError && /STATE_DIR/.test(error.message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
