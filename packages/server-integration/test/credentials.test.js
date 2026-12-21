// Spec customer-server-login: credentials stored at first login (task 7.11).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCredentialStore, createSqliteAdapter } from '../src/credentials.js';
import { startFakeLicenseServer } from './fake-license-server.js';
import { login, startStack, waitFor } from './helpers.js';

const PASSWORD = 'Correct-Horse-Battery-9';
const STORE_KEY = 'store-key-for-tests-only-0123456789';
const OTHER_ID = '99999999-8888-4777-8666-555555555555';

async function readAll(dir) {
  const chunks = [];
  for (const name of await readdir(dir)) {
    // An atomic write may rename its temp file away between readdir and readFile.
    const content = await readFile(path.join(dir, name)).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (content) chunks.push(content);
  }
  return Buffer.concat(chunks);
}

async function stackWithStore(extraOptions = {}, fake) {
  fake ??= await startFakeLicenseServer();
  if (!fake.accounts.has('alice@a.test')) {
    fake.addAccount('alice@a.test', PASSWORD);
    fake.addAccount('bob@a.test', PASSWORD);
  }
  const stack = await startStack({ fake, options: { offlineLogin: true, offlineStoreKey: STORE_KEY, ...extraOptions } });
  await waitFor(() => stack.auth.status().issuer);
  return stack;
}

describe('credential store', () => {
  test('first login stores sub, claims and an encrypted hash; no plaintext anywhere', async () => {
    const stack = await stackWithStore();
    try {
      const { tokens } = await login(stack, 'alice@a.test', PASSWORD);
      const sub = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url')).sub;
      const record = await stack.auth.internals.credentials.get(sub);
      assert.equal(record.email, 'alice@a.test');
      assert.equal(record.claims.email, 'alice@a.test');
      assert.equal(record.credentialsVersion, 1);
      assert.equal(record.salt.length, 16, 'only the random part of the salt is stored');
      await stack.auth.internals.sessions.flush();
      const disk = await readAll(stack.stateDir);
      assert.equal(disk.includes(Buffer.from(PASSWORD)), false, 'no plaintext in the state directory');
      assert.equal(stack.logs.join('\n').includes(PASSWORD), false, 'no plaintext in the logs');
      assert.equal(disk.includes(Buffer.from('$argon2')), false, 'no readable hash encoding');
    } finally {
      await stack.stop();
    }
  });

  test('same password, different salts and ciphertexts', async () => {
    const stack = await stackWithStore();
    try {
      await login(stack, 'alice@a.test', PASSWORD);
      await login(stack, 'bob@a.test', PASSWORD);
      const [a, b] = await stack.auth.internals.credentials.list();
      assert.notDeepEqual(a.salt, b.salt);
      assert.notDeepEqual(a.ciphertext, b.ciphertext);
    } finally {
      await stack.stop();
    }
  });

  test('hash bound to the server UUID; record moved to another user fails', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cred-'));
    const adapter = await createSqliteAdapter(path.join(dir, 'c.sqlite'));
    const log = () => {};
    const store = createCredentialStore({ adapter, serverId: '17271819-9f5c-4afb-b703-44dfafd90631', storeKey: STORE_KEY, log });
    await store.save({ sub: 'alice', email: 'alice@a.test', password: PASSWORD, claims: {}, credentialsVersion: 1 });
    await store.save({ sub: 'bob', email: 'bob@a.test', password: 'bobs-password', claims: {}, credentialsVersion: 1 });
    assert.ok(await store.verify('alice@a.test', PASSWORD));
    assert.equal(await store.verify('alice@a.test', 'wrong'), null);
    assert.equal(await store.verify('nobody@a.test', PASSWORD), undefined);

    const otherServer = createCredentialStore({ adapter, serverId: OTHER_ID, storeKey: STORE_KEY, log });
    assert.equal(await otherServer.verify('alice@a.test', PASSWORD), null, 'other SERVER_ID: no match');

    const alice = await adapter.get('alice');
    const bob = await adapter.get('bob');
    await adapter.put({ ...bob, salt: alice.salt, nonce: alice.nonce, ciphertext: alice.ciphertext });
    assert.equal(await store.verify('bob@a.test', PASSWORD), null, 'copied record does not decrypt for Bob');

    const wrongKey = createCredentialStore({ adapter, serverId: '17271819-9f5c-4afb-b703-44dfafd90631', storeKey: 'another-key-0123456789', log });
    assert.equal(await wrongKey.verify('alice@a.test', PASSWORD), null, 'database without the store key is useless');
    await adapter.close();
    const file = await readFile(path.join(dir, 'c.sqlite'));
    assert.equal(file.includes(Buffer.from(PASSWORD)), false);
  });

  test('server UUID changed: store wiped with a warning', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cred-'));
    const logs = [];
    const a1 = await createSqliteAdapter(path.join(dir, 'c.sqlite'));
    const s1 = createCredentialStore({ adapter: a1, serverId: '17271819-9f5c-4afb-b703-44dfafd90631', storeKey: STORE_KEY, log: (m) => logs.push(m) });
    await s1.checkServerId();
    await s1.save({ sub: 'alice', email: 'alice@a.test', password: PASSWORD, claims: {}, credentialsVersion: 1 });
    await a1.close();
    const a2 = await createSqliteAdapter(path.join(dir, 'c.sqlite'));
    const s2 = createCredentialStore({ adapter: a2, serverId: OTHER_ID, storeKey: STORE_KEY, log: (m) => logs.push(m) });
    await s2.checkServerId();
    assert.deepEqual(await s2.list(), []);
    assert.ok(logs.some((l) => /SERVER_ID changed/.test(l)));
    await a2.close();
  });

  test('offline login disabled: nothing stored; switching it off deletes stored hashes', async () => {
    const fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', PASSWORD);
    const on = await stackWithStore({}, fake);
    await login(on, 'alice@a.test', PASSWORD);
    assert.equal((await on.auth.internals.credentials.list()).length, 1);
    await on.stop({ keepFake: true });

    const off = await startStack({ fake, stateDir: on.stateDir });
    try {
      await waitFor(() => off.auth.status().issuer);
      await login(off, 'alice@a.test', PASSWORD);
      assert.equal(off.auth.internals.credentials, null);
      const adapter = await createSqliteAdapter(path.join(on.stateDir, 'credentials.sqlite'));
      assert.deepEqual(await adapter.list(), []);
      await adapter.close();
      assert.ok(off.logs.some((l) => /deleting 1 stored credential/.test(l)));
    } finally {
      await off.stop();
    }
  });

  test('login after a central password change replaces the stored hash', async () => {
    const stack = await stackWithStore();
    try {
      await login(stack, 'alice@a.test', PASSWORD);
      stack.fake.changePassword('alice@a.test', 'new-password-123');
      await login(stack, 'alice@a.test', 'new-password-123');
      const store = stack.auth.internals.credentials;
      assert.ok(await store.verify('alice@a.test', 'new-password-123'));
      assert.equal(await store.verify('alice@a.test', PASSWORD), null);
      assert.equal((await store.list())[0].credentialsVersion, 2);
    } finally {
      await stack.stop();
    }
  });

  test('wrong password online stores nothing', async () => {
    const stack = await stackWithStore();
    try {
      const { submitForm, openForm, newClient } = await import('./helpers.js');
      await submitForm(stack, await openForm(stack, await newClient()), 'alice@a.test', 'wrong');
      assert.deepEqual(await stack.auth.internals.credentials.list(), []);
    } finally {
      await stack.stop();
    }
  });
});
