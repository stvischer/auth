// Spec: license-server-storage. The driver layer against the database TEST_DATABASE_URL names
// (SQLite without it): uniform rows, portable helpers, transactions, migrations.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, migrate, transaction } from '../src/db/index.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import * as repo from '../src/repository.js';
import { createTestDatabase, relayLogin, startLicenseServer, TEST_DATABASE_KIND, TEST_DATABASE_URL } from './helpers.js';

describe(`driver layer (${new URL(TEST_DATABASE_URL).protocol.slice(0, -1)})`, () => {
  let tdb;
  let db;
  before(async () => {
    // Host clock in another zone than the database; on PostgreSQL the database default too.
    process.env.TZ = 'Europe/Berlin';
    tdb = await createTestDatabase();
    if (TEST_DATABASE_KIND === 'postgres') {
      const { default: pg } = await import('pg');
      const c = new pg.Client({ connectionString: tdb.url });
      await c.connect();
      await c.query(`ALTER DATABASE ${new URL(tdb.url).pathname.slice(1)} SET timezone TO 'Europe/Berlin'`);
      await c.end();
    }
    db = await createDatabase(tdb.url);
  });
  after(async () => {
    await db?.close();
    await tdb?.drop();
  });

  test('migrations: a fresh database gets every version, a second run applies none', async () => {
    assert.deepEqual(
      await migrate(db),
      MIGRATIONS.map((m) => m.version),
    );
    assert.deepEqual(await migrate(db), []);
    const rows = await db.query('SELECT version, name, applied_at FROM schema_migrations ORDER BY version');
    assert.deepEqual(
      rows.map((r) => [r.version, r.name]),
      MIGRATIONS.map((m) => [m.version, m.name]),
    );
    assert.ok(rows[0].applied_at instanceof Date);
  });

  test('upsert inserts, then updates only the listed columns', async () => {
    const sql = db.sql.upsert('customers', ['id', 'name', 'offline_login'], ['id']);
    await db.query(sql, ['up-1', 'First', true]);
    await db.query(sql, ['up-1', 'Second', false]);
    const rows = await db.query('SELECT * FROM customers WHERE id = ?', ['up-1']);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'Second');
    assert.equal(rows[0].offline_login, false);
    assert.ok(rows[0].created_at instanceof Date);
  });

  test('insert-or-ignore reports 1 for a new row and 0 for a duplicate', async () => {
    const sql = db.sql.insertIgnore('counters', ['name', 'value']);
    assert.equal((await db.query(sql, ['ignore-me', 1])).affectedRows, 1);
    assert.equal((await db.query(sql, ['ignore-me', 2])).affectedRows, 0);
    const [row] = await db.query('SELECT value FROM counters WHERE name = ?', ['ignore-me']);
    assert.equal(row.value, 1);
    assert.equal(typeof row.value, 'number');
  });

  test('affectedRows counts matched rows, also when the values do not change', async () => {
    await db.query(db.sql.upsert('customers', ['id', 'name', 'offline_login'], ['id']), ['ar-1', 'Same', false]);
    assert.equal((await db.query('UPDATE customers SET name = ? WHERE id = ?', ['Same', 'ar-1'])).affectedRows, 1);
    assert.equal((await db.query('UPDATE customers SET name = ? WHERE id = ?', ['Same', 'nobody'])).affectedRows, 0);
  });

  test('arrays expand in IN lists; counts are numbers', async () => {
    for (const id of ['in-1', 'in-2', 'in-3']) await db.query(db.sql.upsert('customers', ['id', 'name', 'offline_login'], ['id']), [id, id, false]);
    const rows = await db.query('SELECT id FROM customers WHERE id IN (?) ORDER BY id', [['in-1', 'in-3', 'missing']]);
    assert.deepEqual(
      rows.map((r) => r.id),
      ['in-1', 'in-3'],
    );
    const [count] = await db.query('SELECT COUNT(*) AS n FROM customers WHERE id IN (?)', [['in-1', 'in-2', 'in-3']]);
    assert.equal(count.n, 3);
  });

  test('timestamps round-trip as UTC, whatever zone the host and the database use', async () => {
    await repo.upsertCustomer(db, { id: 'tz-1', name: 'TZ' });
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    await repo.upsertLicense(db, { id: 'tz-1-license', customerId: 'tz-1', expiresAt, leaseGraceSeconds: 60 });
    const license = await repo.findLicense(db, 'tz-1-license');
    assert.equal(license.expiresAt.toISOString(), '2027-01-01T00:00:00.000Z');
    assert.equal(repo.licenseProblem(license, new Date('2026-12-31T23:59:59.999Z')), null);
    assert.equal(repo.licenseProblem(license, expiresAt), 'license expired');
    // Comparisons in SQL agree with the JavaScript ones.
    const due = async (at) => (await db.query('SELECT id FROM licenses WHERE id = ? AND expires_at <= ?', ['tz-1-license', at])).length;
    assert.equal(await due(new Date('2026-12-31T23:59:59.999Z')), 0);
    assert.equal(await due(expiresAt), 1);
  });

  test('JSON columns come back as objects', async () => {
    await db.query('INSERT INTO outbox (type, payload) VALUES (?, ?)', ['test.json', JSON.stringify({ a: [1, 'b'], n: null })]);
    const [row] = await db.query('SELECT * FROM outbox WHERE type = ?', ['test.json']);
    assert.deepEqual(row.payload, { a: [1, 'b'], n: null });
    assert.equal(typeof row.id, 'number');
    assert.ok(row.next_attempt_at instanceof Date);
  });

  test('deleteLimited deletes at most the limit', async () => {
    for (let i = 0; i < 5; i += 1) await db.query('INSERT INTO outbox (type, payload) VALUES (?, ?)', ['test.limit', '{}']);
    const r = await db.query(db.sql.deleteLimited('outbox', 'type = ?', 3), ['test.limit']);
    assert.equal(r.affectedRows, 3);
    const [left] = await db.query('SELECT COUNT(*) AS n FROM outbox WHERE type = ?', ['test.limit']);
    assert.equal(left.n, 2);
  });

  test('concurrent transactions with row locks do not lose updates', async () => {
    await db.query('INSERT INTO counters (name, value) VALUES (?, ?)', ['tx-counter', 0]);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        transaction(db, async (tx) => {
          const [row] = await tx.query(`SELECT value FROM counters WHERE name = ?${tx.sql.forUpdate()}`, ['tx-counter']);
          await new Promise((r) => setTimeout(r, 2));
          await tx.query('UPDATE counters SET value = ? WHERE name = ?', [row.value + 1, 'tx-counter']);
        }),
      ),
    );
    const [row] = await db.query('SELECT value FROM counters WHERE name = ?', ['tx-counter']);
    assert.equal(row.value, 10);
  });

  test('MySQL: the portable statements run without deprecation warnings', async (t) => {
    if (db.dialect !== 'mysql') return t.skip(`only on MySQL (this is ${db.dialect})`);
    await transaction(db, async (tx) => {
      const warnings = async (label) => assert.deepEqual(await tx.query('SHOW WARNINGS'), [], label);
      await repo.upsertCustomer(tx, { id: 'warn-1', name: 'W' });
      await warnings('upsert');
      await tx.query(tx.sql.insertIgnore('counters', ['name', 'value']), ['warn-c', 1]);
      await warnings('insert-or-ignore');
      await tx.query(`SELECT * FROM customers WHERE id = ?${tx.sql.forUpdate({ skipLocked: true })}`, ['warn-1']);
      await warnings('row lock');
      await tx.query(tx.sql.deleteLimited('outbox', 'type = ?', 10), ['none']);
      await warnings('limited delete');
    });
  });

  test('mariadb:// and mysql://: the server decides the dialect, not the scheme', async (t) => {
    if (TEST_DATABASE_KIND !== 'mariadb') return t.skip('only on MariaDB or MySQL');
    const other = new URL(tdb.url);
    other.protocol = other.protocol === 'mysql:' ? 'mariadb:' : 'mysql:';
    const swapped = await createDatabase(other.href);
    try {
      assert.equal(swapped.dialect, db.dialect);
      assert.equal(swapped.dialect, /mariadb/i.test(swapped.serverVersion) ? 'mariadb' : 'mysql');
      assert.deepEqual(await migrate(swapped), []);
      await repo.upsertCustomer(swapped, { id: 'scheme-1', name: 'One' });
      await repo.upsertCustomer(swapped, { id: 'scheme-1', name: 'Two' });
      assert.equal((await swapped.query('SELECT name FROM customers WHERE id = ?', ['scheme-1']))[0].name, 'Two');
    } finally {
      await swapped.close();
    }
  });

  test('a failing transaction rolls back', async () => {
    await assert.rejects(
      transaction(db, async (tx) => {
        await tx.query('INSERT INTO counters (name, value) VALUES (?, ?)', ['rolled-back', 1]);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.deepEqual(await db.query('SELECT * FROM counters WHERE name = ?', ['rolled-back']), []);
  });
});

describe(`concurrent logins (${new URL(TEST_DATABASE_URL).protocol.slice(0, -1)})`, () => {
  let t;
  before(async () => {
    t = await startLicenseServer();
  });
  after(() => t?.stop());

  test('two logins for one account at the same time leave exactly one active session', async () => {
    const results = await Promise.all([relayLogin(t.base), relayLogin(t.base), relayLogin(t.base)]);
    assert.ok(results.every((r) => r.status === 200));
    const alice = await repo.findAccountByEmail(t.server.pool, 'alice@a.test');
    const active = await repo.activeSessionsForAccount(t.server.pool, alice.id);
    assert.equal(active.length, 1);
    const all = await t.server.pool.query('SELECT status, revoked_reason FROM sessions WHERE account_id = ?', [alice.id]);
    assert.equal(all.length, 3);
    assert.equal(all.filter((s) => s.status === 'revoked' && s.revoked_reason === 'superseded').length, 2);
  });
});
