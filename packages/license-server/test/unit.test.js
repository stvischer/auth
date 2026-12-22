// Unit tests that need no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandEnv } from '../src/admin.js';
import { optionsFromEnv, parseDuration } from '../src/cli.js';
import { assertSecureUrl, ConfigurationError, resolveOptions, DEFAULTS } from '../src/config.js';
import { loadSigningKeys, rotateSigningKey } from '../src/keys.js';
import { hashClientSecret, hashPassword, verifyClientSecret, verifyPassword } from '../src/passwords.js';
import { createRateLimiter } from '../src/rate-limit.js';
import { readServerId } from '../src/server-identity.js';
import { checkServerVersion, createDatabase, toUtcDatetime } from '../src/db/index.js';
import { expandArrays, numberPlaceholders } from '../src/db/params.js';
import { BOOLEAN_COLUMNS, JSON_COLUMNS, normalizeRow, TIMESTAMP_COLUMNS } from '../src/db/columns.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { retrying } from '../src/db/sql.js';

const execFileAsync = promisify(execFile);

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

test('placeholders: arrays expand to one placeholder per element', () => {
  assert.deepEqual(expandArrays('SELECT * FROM t WHERE a = ? AND id IN (?)', [1, ['x', 'y', 'z']]), {
    sql: 'SELECT * FROM t WHERE a = ? AND id IN (?, ?, ?)',
    params: [1, 'x', 'y', 'z'],
  });
  assert.deepEqual(expandArrays('DELETE FROM t WHERE g IN (?) OR id IN (?)', [['a'], ['b', 'c']]).params, ['a', 'b', 'c']);
  assert.throws(() => expandArrays('SELECT * FROM t WHERE id IN (?)', [[]]), /empty array/);
});

test('placeholders: question marks in literals, identifiers and comments are left alone', () => {
  const sql = `SELECT '?', 'it''s ?', "a?b", \`c?\` -- why?
    FROM t /* what? */ WHERE x = ? AND y IN (?)`;
  const { sql: out, params } = expandArrays(sql, [1, [2, 3]]);
  assert.deepEqual(params, [1, 2, 3]);
  assert.ok(out.endsWith('WHERE x = ? AND y IN (?, ?)'));
  assert.equal(numberPlaceholders(out).match(/\$\d/g).join(','), '$1,$2,$3');
  assert.ok(numberPlaceholders(out).startsWith(`SELECT '?', 'it''s ?', "a?b", \`c?\` -- why?`));
});

test('placeholders: a count mismatch is an error, not a driver-specific failure', () => {
  assert.throws(() => expandArrays('SELECT ? , ?', [1]), /2 placeholders but 1/);
  assert.throws(() => expandArrays('SELECT ?', [1, [2]]), /more placeholders|placeholders but/);
  assert.equal(numberPlaceholders('UPDATE t SET a = ?, b = ? WHERE c = ?'), 'UPDATE t SET a = $1, b = $2 WHERE c = $3');
});

test('row normalization covers every DATETIME, JSON and BOOLEAN column of the MariaDB schema', () => {
  const ddl = MIGRATIONS.flatMap((m) => m.statements.mariadb ?? m.statements).filter((s) => typeof s === 'string');
  const missing = [];
  for (const statement of ddl) {
    for (const [, name, type] of statement.matchAll(/^\s*(?:ALTER TABLE \w+ ADD COLUMN )?([a-z_]+)\s+(DATETIME|JSON|BOOLEAN)\b/gim)) {
      const list = { DATETIME: TIMESTAMP_COLUMNS, JSON: JSON_COLUMNS, BOOLEAN: BOOLEAN_COLUMNS }[type.toUpperCase()];
      if (!list.has(name)) missing.push(`${name} (${type})`);
    }
  }
  assert.deepEqual(missing, []);
  const row = normalizeRow({ created_at: '2026-03-29 01:30:00.123', payload: '{"a":1}', blocked: 1, disabled: 0, n: 3 });
  assert.deepEqual(row, { created_at: new Date('2026-03-29T01:30:00.123Z'), payload: { a: 1 }, blocked: true, disabled: false, n: 3 });
});

test('database URL: an unknown scheme fails and names the supported ones', async () => {
  await assert.rejects(createDatabase('mongodb://db:27017/license'), (e) => {
    assert.match(e.message, /unsupported database URL scheme mongodb:/);
    for (const scheme of ['mariadb://', 'mysql://', 'postgres://', 'postgresql://', 'sqlite://']) assert.ok(e.message.includes(scheme), scheme);
    return true;
  });
  await assert.rejects(createDatabase('not a url'), /must start with one of mariadb:\/\//);
});

test('database version: too old servers are refused with found and required version', () => {
  assert.throws(() => checkServerVersion('postgres', '130011'), /PostgreSQL 13 is too old: the license server needs PostgreSQL 15 or newer/);
  assert.throws(() => checkServerVersion('mariadb', '10.11.6-MariaDB-ubu2204'), /MariaDB 10\.11 is too old.*MariaDB 11\.4/);
  assert.throws(() => checkServerVersion('mysql', '8.0.36'), /MySQL 8\.0 is too old.*MySQL 8\.4/);
  assert.throws(() => checkServerVersion('sqlite', '3.34.1'), /SQLite 3\.34 is too old/);
  for (const [dialect, v] of [
    ['postgres', '150004'],
    ['postgres', '170002'],
    ['mariadb', '11.4.5-MariaDB-ubu2404'],
    ['mariadb', '11.8.2-MariaDB'],
    ['mysql', '8.4.3'],
    ['mysql', '9.1.0'],
    ['sqlite', '3.45.1'],
  ]) {
    assert.doesNotThrow(() => checkServerVersion(dialect, v), `${dialect} ${v}`);
  }
});

test('migrations: every version exists for every dialect, with the same tables and columns', () => {
  assert.deepEqual(
    MIGRATIONS.map((m) => m.version),
    MIGRATIONS.map((_, i) => i + 1),
    'versions are 1..n in order',
  );
  for (const m of MIGRATIONS) {
    assert.ok(m.name, `migration ${m.version} has a name`);
    for (const dialect of ['mariadb', 'postgres', 'sqlite']) {
      assert.ok(m.statements[dialect]?.length > 0, `migration ${m.version} (${m.name}) has statements for ${dialect}`);
    }
    if (m.statements.mysql) assert.ok(m.statements.mysql.length > 0);
  }
  // Tables and their columns, as the CREATE TABLE statements of all migrations define them.
  const schema = (dialect) => {
    const tables = {};
    for (const m of MIGRATIONS) {
      for (const st of m.statements[dialect]) {
        if (typeof st !== 'string') continue;
        const added = /^\s*ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(st);
        if (added) {
          tables[added[1]] = [...tables[added[1]], added[2]].sort();
          continue;
        }
        const t = /^\s*CREATE TABLE (\w+) \(([\s\S]*)\)/i.exec(st);
        if (!t) continue;
        tables[t[1]] = [...t[2].matchAll(/^\s*([a-z_]+)\s+[A-Z]/gm)]
          .map((c) => c[1])
          .filter((c) => !['constraint', 'primary', 'unique', 'key'].includes(c))
          .sort();
      }
    }
    return tables;
  };
  const reference = schema('mariadb');
  assert.ok(Object.keys(reference).length >= 12);
  assert.deepEqual(schema('postgres'), reference);
  assert.deepEqual(schema('sqlite'), reference);
});

test('transactions: deadlocks are retried up to three times, other errors are not', async () => {
  let calls = 0;
  const deadlock = Object.assign(new Error('deadlock'), { errno: 1213 });
  const isDeadlock = (e) => e.errno === 1213;
  assert.equal(
    await retrying(async () => {
      calls += 1;
      if (calls < 3) throw deadlock;
      return 'ok';
    }, isDeadlock),
    'ok',
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    retrying(async () => {
      calls += 1;
      throw deadlock;
    }, isDeadlock),
    /deadlock/,
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    retrying(async () => {
      calls += 1;
      throw new Error('other');
    }, isDeadlock),
    /other/,
  );
  assert.equal(calls, 1);
});

test('signing keys: simultaneous first loads in one process create one key, and leave no temporary files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keys-'));
  const results = await Promise.all(Array.from({ length: 10 }, () => loadSigningKeys(dir, { overlapSeconds: 3600 })));
  const kids = new Set(results.map((keys) => keys[0].kid));
  assert.equal(kids.size, 1, 'every caller got the same signing key');
  const file = JSON.parse(await readFile(path.join(dir, 'keys.json'), 'utf8'));
  assert.equal(file.keys.length, 1);
  assert.equal(file.keys[0].jwk.kid, [...kids][0], 'the key on disk is the one handed out');
  assert.deepEqual(await readdir(dir), ['keys.json']);
});

test('signing keys: simultaneous first loads in several processes agree on one key', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keys-'));
  const keysModule = new URL('../src/keys.js', import.meta.url).href;
  const script = `const { loadSigningKeys } = await import(${JSON.stringify(keysModule)});
    console.log((await loadSigningKeys(${JSON.stringify(dir)}, { overlapSeconds: 3600 }))[0].kid);`;
  const outputs = await Promise.all(
    Array.from({ length: 4 }, () => execFileAsync(process.execPath, ['--input-type=module', '-e', script]).then((r) => r.stdout.trim())),
  );
  assert.equal(new Set(outputs).size, 1, outputs.join(', '));
  const file = JSON.parse(await readFile(path.join(dir, 'keys.json'), 'utf8'));
  assert.deepEqual(
    file.keys.map((k) => k.jwk.kid),
    [outputs[0]],
  );
});

test('signing keys: pruning at startup does not undo a rotation running at the same time', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keys-'));
  await loadSigningKeys(dir, { overlapSeconds: 3600 });
  await rotateSigningKey(dir, { overlapSeconds: 3600 }); // now one retired key, which overlap 0 prunes
  const [kid] = await Promise.all([
    rotateSigningKey(dir, { overlapSeconds: 3600 }),
    ...Array.from({ length: 5 }, () => loadSigningKeys(dir, { overlapSeconds: 0 })),
  ]);
  const file = JSON.parse(await readFile(path.join(dir, 'keys.json'), 'utf8'));
  assert.equal(file.keys[0].jwk.kid, kid, 'the rotated key is the signing key on disk');
  assert.equal((await loadSigningKeys(dir, { overlapSeconds: 3600 }))[0].kid, kid);
});

test('signing keys: a lock from a crashed process is removed after a while, a live one is waited for', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keys-'));
  const lock = path.join(dir, 'keys.json.lock');
  await writeFile(lock, '99999\n');
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  assert.equal((await loadSigningKeys(dir, { overlapSeconds: 3600 })).length, 1);
  assert.deepEqual(await readdir(dir), ['keys.json']);

  await rotateSigningKey(dir, { overlapSeconds: 3600 });
  await writeFile(lock, '99999\n'); // fresh: held by someone else
  let done = false;
  const pending = loadSigningKeys(dir, { overlapSeconds: 0 }).then((keys) => {
    done = true;
    return keys;
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(done, false, 'waits while the lock is held');
  await rm(lock);
  assert.equal((await pending).length, 1);
});
