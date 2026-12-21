// The seeding / operator CLI against a real database.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { createPool } from '../src/db/index.js';
import * as repo from '../src/repository.js';
import { createTestDatabase, skipWithoutDb } from './helpers.js';

describe('CLI', { skip: skipWithoutDb }, () => {
  let db;
  let env;
  let pool;
  const lines = [];
  const run = (...argv) => runCli(argv, env, { log: () => {}, out: (s) => lines.push(s) });

  before(async () => {
    db = await createTestDatabase();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-'));
    const seedFile = path.join(dir, 'seed.json');
    await writeFile(
      seedFile,
      JSON.stringify({
        customers: [
          {
            id: 'customer-a',
            license: { leaseGracePeriodSeconds: '${LEASE_GRACE_PERIOD_S}' },
            client: { clientId: 'customer-a', clientSecret: 's', audience: '${ORIGIN}', offlineLogin: true },
            accounts: [{ email: 'alice@a.test', password: 'sandbox' }],
          },
        ],
      }),
    );
    env = { DATABASE_URL: db.url, LEASE_GRACE_PERIOD_S: '600', ORIGIN: 'http://customer-a.localhost', KEYS_DIR: dir, SEED: seedFile };
    pool = createPool(db.url);
  });
  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test('seed --if-empty seeds once', async () => {
    await run('seed', env.SEED, '--if-empty');
    const license = await repo.findLicenseByCustomer(pool, 'customer-a');
    assert.equal(license.leaseGraceSeconds, 600);
    assert.equal((await repo.findClient(pool, 'customer-a')).audience, 'http://customer-a.localhost');
    await run('seed', env.SEED, '--if-empty');
    assert.match(lines.at(-1), /skipped/);
  });

  test('account add, password, disable', async () => {
    await run('account', 'add', 'bob@a.test', '--customer', 'customer-a', '--password', 'pw');
    const bob = await repo.findAccountByEmail(pool, 'bob@a.test');
    assert.equal(bob.credentialsVersion, 1);
    await run('account', 'password', 'bob@a.test', '--password', 'pw2');
    assert.equal((await repo.findAccountByEmail(pool, 'bob@a.test')).credentialsVersion, 2);
    await run('account', 'disable', 'bob@a.test');
    assert.equal((await repo.findAccountByEmail(pool, 'bob@a.test')).disabled, true);
  });

  test('license suspend, resume, grace, expire', async () => {
    await run('license', 'suspend', 'customer-a');
    assert.equal((await repo.findLicenseByCustomer(pool, 'customer-a')).status, 'suspended');
    await run('license', 'resume', 'customer-a');
    assert.equal((await repo.findLicenseByCustomer(pool, 'customer-a')).status, 'active');
    await run('license', 'grace', 'customer-a', '72h');
    assert.equal((await repo.findLicenseByCustomer(pool, 'customer-a')).leaseGraceSeconds, 259200);
    await run('license', 'expire', 'customer-a', 'never');
    assert.equal((await repo.findLicenseByCustomer(pool, 'customer-a')).expiresAt, null);
  });

  test('server list and block', async () => {
    const id = '17271819-9f5c-4afb-b703-44dfafd90631';
    await repo.touchServer(pool, { id, customerId: 'customer-a' });
    await run('server', 'list', '--json');
    assert.equal(JSON.parse(lines.at(-1))[0].id, id);
    await run('server', 'block', id);
    assert.equal((await repo.findServer(pool, id)).blocked, true);
    await assert.rejects(() => run('server', 'block', '00000000-0000-4000-8000-000000000000'), /unknown server/);
  });

  test('keys rotate', async () => {
    await run('keys', 'rotate');
    assert.match(lines.at(-1), /new signing key/);
  });

  test('unknown command fails', async () => {
    await assert.rejects(() => run('frobnicate'), /unknown command/);
  });
});
