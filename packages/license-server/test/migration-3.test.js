// multi-site-customers task 2.1: migration 3 ("customer sites") on a database that already has data,
// against the database TEST_DATABASE_URL names (SQLite without it). Every row must survive, and the
// new columns must be backfilled as design M4 and M6 describe.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, migrate } from '../src/db/index.js';
import * as repo from '../src/repository.js';
import { createTestDatabase, TEST_DATABASE_URL } from './helpers.js';

const SERVER_1 = '11111111-1111-4111-8111-111111111111';
const SERVER_2 = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const at = (iso) => new Date(iso);

const counts = async (db) => {
  const out = {};
  for (const table of ['customers', 'licenses', 'accounts', 'customer_servers', 'sessions', 'outbox', 'offline_events']) {
    out[table] = (await db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
  }
  return out;
};

describe(`migration 3 on an existing database (${new URL(TEST_DATABASE_URL).protocol.slice(0, -1)})`, () => {
  let tdb;
  let db;
  let before3;

  before(async () => {
    tdb = await createTestDatabase();
    db = await createDatabase(tdb.url);
    assert.deepEqual(await migrate(db, { until: 2 }), [1, 2]);

    // Data as the license server writes it before migration 3.
    await repo.upsertCustomer(db, { id: 'cust', name: 'Customer' });
    await repo.upsertLicense(db, { id: 'cust-license', customerId: 'cust', leaseGraceSeconds: 600 });
    await db.query('INSERT INTO accounts (id, customer_id, email, password_hash, sync_version) VALUES (?, ?, ?, ?, ?)', [ACCOUNT, 'cust', 'a@x.test', 'h', 1]);
    for (const id of [SERVER_1, SERVER_2]) await repo.touchServer(db, { id, customerId: 'cust', driftMs: 0 });
    const session = (id, serverId) => ({
      id,
      accountId: ACCOUNT,
      customerId: 'cust',
      licenseId: 'cust-license',
      clientId: 'cust',
      serverId,
      authTime: at('2026-12-01T10:00:00Z'),
      createdAt: at('2026-12-01T10:00:00Z'),
    });
    await repo.insertSession(db, session('sid-1', SERVER_1));
    await repo.insertSession(db, session('sid-2', SERVER_2));
    // A revocation of each session; the payload names the same server as the session.
    await repo.enqueue(db, 'session.revoked', { sid: 'sid-1', sub: ACCOUNT, reason: 'superseded', serverId: SERVER_1 });
    await repo.enqueue(db, 'session.revoked', { sid: 'sid-2', sub: ACCOUNT, reason: 'logout', serverId: SERVER_2 });
    // The session row decides when payload and session disagree (design M4: "joining on the session").
    await repo.enqueue(db, 'session.revoked', { sid: 'sid-2', sub: ACCOUNT, reason: 'revoked', serverId: SERVER_1 });
    // No session row: the payload's serverId is the fallback.
    await repo.enqueue(db, 'session.revoked', { sid: 'gone', sub: ACCOUNT, reason: 'revoked', serverId: SERVER_2 });
    // Nothing to resolve: stays NULL and falls back to the client URI at delivery.
    await repo.enqueue(db, 'session.revoked', { sid: 'gone', sub: ACCOUNT, reason: 'revoked' });
    // Other event types are not addressed to a site.
    await repo.enqueue(db, 'other.event', { sid: 'sid-1', serverId: SERVER_1 });
    await repo.insertOfflineEvent(db, {
      serverId: SERVER_1,
      customerId: 'cust',
      type: 'login',
      sub: ACCOUNT,
      sid: 'off-1',
      occurredAt: at('2026-12-02T08:30:00.250Z'),
      payload: { sid: 'off-1' },
    });
    before3 = await counts(db);
  });

  after(async () => {
    await db?.close();
    await tdb?.drop();
  });

  test('applies only migration 3 and keeps every row', async () => {
    assert.deepEqual(await migrate(db), [3]);
    assert.deepEqual(await counts(db), before3);
    assert.deepEqual(await migrate(db), []);
  });

  test('customer_servers: backchannel_logout_uri is added and empty', async () => {
    const rows = await db.query('SELECT id, backchannel_logout_uri FROM customer_servers ORDER BY id');
    assert.deepEqual(rows, [
      { id: SERVER_1, backchannel_logout_uri: null },
      { id: SERVER_2, backchannel_logout_uri: null },
    ]);
  });

  test('outbox: server_id comes from the revoked session, else from the payload, else stays NULL', async () => {
    const rows = await db.query('SELECT type, payload, server_id FROM outbox ORDER BY id');
    assert.deepEqual(
      rows.map((r) => [r.type, r.payload.reason ?? null, r.server_id]),
      [
        ['session.revoked', 'superseded', SERVER_1],
        ['session.revoked', 'logout', SERVER_2],
        ['session.revoked', 'revoked', SERVER_2], // the session's site, not the payload's
        ['session.revoked', 'revoked', SERVER_2], // no session: from the payload
        ['session.revoked', 'revoked', null], // nothing to resolve
        ['other.event', null, null],
      ],
    );
  });

  test('offline_events: effective_at starts as the raw journal time', async () => {
    const [row] = await db.query('SELECT occurred_at, effective_at FROM offline_events');
    assert.ok(row.effective_at instanceof Date);
    assert.equal(row.effective_at.toISOString(), '2026-12-02T08:30:00.250Z');
    assert.equal(row.effective_at.getTime(), row.occurred_at.getTime());
  });

  test('the new outbox index exists', async () => {
    const indexes = {
      mariadb: "SELECT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'outbox'",
      mysql: "SELECT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'outbox'",
      postgres: "SELECT indexname AS name FROM pg_indexes WHERE tablename = 'outbox'",
      sqlite: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'outbox'",
    }[db.dialect];
    const names = (await db.query(indexes)).map((r) => r.name ?? r.NAME ?? r.INDEX_NAME);
    assert.ok(names.includes('outbox_server_pending'), names.join(', '));
  });
});
