// Schema migrations, applied in order and recorded in `schema_migrations`.
// Never edit a released migration: add a new one.

import { hashClientSecret } from '../passwords.js';

/**
 * Migration 2 without SQL hash functions (SQLite has none): hashes in JavaScript, with the same
 * format as SHA2() on MariaDB. On a database created after the migration it changes no row.
 * @param {import('./sql.js').Queryable} q
 */
async function hashPlainClientSecrets(q) {
  const rows = await q.query("SELECT client_id, client_secret FROM oauth_clients WHERE client_secret NOT LIKE 'sha256:%'");
  for (const row of rows) {
    await q.query('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?', [hashClientSecret(row.client_secret), row.client_id]);
  }
}

/**
 * @typedef {string | ((q: import('./sql.js').Queryable) => Promise<void>)} Statement
 * @type {{ version: number, name: string, statements: { mariadb: Statement[], mysql?: Statement[], postgres: Statement[], sqlite: Statement[] } }[]}
 */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'initial schema',
    statements: {
      mariadb: [
        `CREATE TABLE customers (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        offline_login BOOLEAN NOT NULL DEFAULT FALSE,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB`,
        `CREATE TABLE licenses (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        customer_id VARCHAR(64) NOT NULL,
        status ENUM('active','suspended') NOT NULL DEFAULT 'active',
        expires_at DATETIME(3) NULL,
        max_sessions INT NOT NULL DEFAULT 1,
        lease_grace_seconds INT NOT NULL DEFAULT 259200,
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        UNIQUE KEY licenses_customer (customer_id),
        CONSTRAINT licenses_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
      ) ENGINE=InnoDB`,
        `CREATE TABLE oauth_clients (
        client_id VARCHAR(128) NOT NULL PRIMARY KEY,
        customer_id VARCHAR(64) NOT NULL,
        client_secret VARCHAR(255) NOT NULL,
        audience VARCHAR(512) NOT NULL,
        redirect_uris JSON NOT NULL,
        post_logout_redirect_uris JSON NOT NULL,
        backchannel_logout_uri VARCHAR(512) NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        UNIQUE KEY oauth_clients_customer (customer_id),
        CONSTRAINT oauth_clients_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
      ) ENGINE=InnoDB`,
        `CREATE TABLE accounts (
        id CHAR(36) NOT NULL PRIMARY KEY,
        customer_id VARCHAR(64) NOT NULL,
        email VARCHAR(320) NOT NULL,
        name VARCHAR(255) NOT NULL DEFAULT '',
        password_hash VARCHAR(255) NOT NULL,
        credentials_version INT NOT NULL DEFAULT 1,
        disabled BOOLEAN NOT NULL DEFAULT FALSE,
        sync_version BIGINT NOT NULL DEFAULT 0,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        UNIQUE KEY accounts_email (email),
        KEY accounts_sync (customer_id, sync_version),
        CONSTRAINT accounts_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
      ) ENGINE=InnoDB`,
        // Global, monotonically increasing version for the account sync.
        `CREATE TABLE counters (
        name VARCHAR(64) NOT NULL PRIMARY KEY,
        value BIGINT NOT NULL
      ) ENGINE=InnoDB`,
        `INSERT INTO counters (name, value) VALUES ('account_sync', 0)`,
        `CREATE TABLE customer_servers (
        id CHAR(36) NOT NULL PRIMARY KEY,
        customer_id VARCHAR(64) NOT NULL,
        blocked BOOLEAN NOT NULL DEFAULT FALSE,
        first_contact_at DATETIME(3) NOT NULL,
        last_contact_at DATETIME(3) NOT NULL,
        last_drift_ms INT NULL,
        KEY customer_servers_customer (customer_id),
        CONSTRAINT customer_servers_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
      ) ENGINE=InnoDB`,
        `CREATE TABLE server_account_links (
        server_id CHAR(36) NOT NULL,
        account_id CHAR(36) NOT NULL,
        first_login_at DATETIME(3) NOT NULL,
        latest_login_at DATETIME(3) NOT NULL,
        PRIMARY KEY (server_id, account_id),
        CONSTRAINT links_server_fk FOREIGN KEY (server_id) REFERENCES customer_servers(id),
        CONSTRAINT links_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
      ) ENGINE=InnoDB`,
        `CREATE TABLE sessions (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        account_id CHAR(36) NOT NULL,
        customer_id VARCHAR(64) NOT NULL,
        license_id VARCHAR(64) NOT NULL,
        client_id VARCHAR(128) NOT NULL,
        server_id CHAR(36) NOT NULL,
        grant_id VARCHAR(128) NULL,
        ofk VARCHAR(128) NULL,
        origin ENUM('central','offline') NOT NULL DEFAULT 'central',
        status ENUM('active','revoked') NOT NULL DEFAULT 'active',
        revoked_reason VARCHAR(32) NULL,
        auth_time DATETIME(3) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        revoked_at DATETIME(3) NULL,
        KEY sessions_account_status (account_id, status, created_at),
        KEY sessions_license_status (license_id, status),
        KEY sessions_grant (grant_id),
        CONSTRAINT sessions_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
      ) ENGINE=InnoDB`,
        // oidc-provider models (adapter): one row per stored entity, JSON payload.
        `CREATE TABLE oidc_payloads (
        model VARCHAR(64) NOT NULL,
        id VARCHAR(255) NOT NULL,
        payload JSON NOT NULL,
        grant_id VARCHAR(255) NULL,
        uid VARCHAR(255) NULL,
        user_code VARCHAR(255) NULL,
        expires_at DATETIME(3) NULL,
        consumed_at DATETIME(3) NULL,
        PRIMARY KEY (model, id),
        KEY oidc_grant (grant_id),
        KEY oidc_uid (uid),
        KEY oidc_user_code (user_code),
        KEY oidc_expires (expires_at)
      ) ENGINE=InnoDB`,
        // Transactional outbox: written in the same transaction as the revocation.
        `CREATE TABLE outbox (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        type VARCHAR(64) NOT NULL,
        payload JSON NOT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        attempts INT NOT NULL DEFAULT 0,
        next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        delivered_at DATETIME(3) NULL,
        failed_at DATETIME(3) NULL,
        last_error VARCHAR(1024) NULL,
        KEY outbox_pending (delivered_at, failed_at, next_attempt_at)
      ) ENGINE=InnoDB`,
        `CREATE TABLE offline_events (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        server_id CHAR(36) NOT NULL,
        customer_id VARCHAR(64) NOT NULL,
        type VARCHAR(32) NOT NULL,
        sub CHAR(36) NOT NULL,
        sid VARCHAR(64) NOT NULL,
        occurred_at DATETIME(3) NOT NULL,
        received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        payload JSON NOT NULL,
        UNIQUE KEY offline_events_dedupe (server_id, sid, type, occurred_at),
        KEY offline_events_sub (sub)
      ) ENGINE=InnoDB`,
        // Outage bookkeeping per customer server, for alerts on long or repeated offline periods.
        `CREATE TABLE offline_periods (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        server_id CHAR(36) NOT NULL,
        customer_id VARCHAR(64) NOT NULL,
        started_at DATETIME(3) NOT NULL,
        ended_at DATETIME(3) NOT NULL,
        KEY offline_periods_customer (customer_id, started_at)
      ) ENGINE=InnoDB`,
      ],
      postgres: [
        `CREATE TABLE customers (
          id VARCHAR(64) NOT NULL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          offline_login BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
        )`,
        `CREATE TABLE licenses (
          id VARCHAR(64) NOT NULL PRIMARY KEY,
          customer_id VARCHAR(64) NOT NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          expires_at TIMESTAMPTZ(3) NULL,
          max_sessions INT NOT NULL DEFAULT 1,
          lease_grace_seconds INT NOT NULL DEFAULT 259200,
          updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          CONSTRAINT licenses_customer UNIQUE (customer_id),
          CONSTRAINT licenses_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE oauth_clients (
          client_id VARCHAR(128) NOT NULL PRIMARY KEY,
          customer_id VARCHAR(64) NOT NULL,
          client_secret VARCHAR(255) NOT NULL,
          audience VARCHAR(512) NOT NULL,
          redirect_uris JSONB NOT NULL,
          post_logout_redirect_uris JSONB NOT NULL,
          backchannel_logout_uri VARCHAR(512) NULL,
          created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          CONSTRAINT oauth_clients_customer UNIQUE (customer_id),
          CONSTRAINT oauth_clients_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE accounts (
          id CHAR(36) NOT NULL PRIMARY KEY,
          customer_id VARCHAR(64) NOT NULL,
          email VARCHAR(320) NOT NULL,
          name VARCHAR(255) NOT NULL DEFAULT '',
          password_hash VARCHAR(255) NOT NULL,
          credentials_version INT NOT NULL DEFAULT 1,
          disabled BOOLEAN NOT NULL DEFAULT FALSE,
          sync_version BIGINT NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          CONSTRAINT accounts_email UNIQUE (email),
          CONSTRAINT accounts_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE INDEX accounts_sync ON accounts (customer_id, sync_version)`,
        `CREATE TABLE counters (
          name VARCHAR(64) NOT NULL PRIMARY KEY,
          value BIGINT NOT NULL
        )`,
        `INSERT INTO counters (name, value) VALUES ('account_sync', 0)`,
        `CREATE TABLE customer_servers (
          id CHAR(36) NOT NULL PRIMARY KEY,
          customer_id VARCHAR(64) NOT NULL,
          blocked BOOLEAN NOT NULL DEFAULT FALSE,
          first_contact_at TIMESTAMPTZ(3) NOT NULL,
          last_contact_at TIMESTAMPTZ(3) NOT NULL,
          last_drift_ms INT NULL,
          CONSTRAINT customer_servers_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE INDEX customer_servers_customer ON customer_servers (customer_id)`,
        `CREATE TABLE server_account_links (
          server_id CHAR(36) NOT NULL,
          account_id CHAR(36) NOT NULL,
          first_login_at TIMESTAMPTZ(3) NOT NULL,
          latest_login_at TIMESTAMPTZ(3) NOT NULL,
          PRIMARY KEY (server_id, account_id),
          CONSTRAINT links_server_fk FOREIGN KEY (server_id) REFERENCES customer_servers(id),
          CONSTRAINT links_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
        )`,
        `CREATE TABLE sessions (
          id VARCHAR(64) NOT NULL PRIMARY KEY,
          account_id CHAR(36) NOT NULL,
          customer_id VARCHAR(64) NOT NULL,
          license_id VARCHAR(64) NOT NULL,
          client_id VARCHAR(128) NOT NULL,
          server_id CHAR(36) NOT NULL,
          grant_id VARCHAR(128) NULL,
          ofk VARCHAR(128) NULL,
          origin VARCHAR(16) NOT NULL DEFAULT 'central' CHECK (origin IN ('central', 'offline')),
          status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
          revoked_reason VARCHAR(32) NULL,
          auth_time TIMESTAMPTZ(3) NOT NULL,
          created_at TIMESTAMPTZ(3) NOT NULL,
          revoked_at TIMESTAMPTZ(3) NULL,
          CONSTRAINT sessions_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
        )`,
        `CREATE INDEX sessions_account_status ON sessions (account_id, status, created_at)`,
        `CREATE INDEX sessions_license_status ON sessions (license_id, status)`,
        `CREATE INDEX sessions_grant ON sessions (grant_id)`,
        `CREATE TABLE oidc_payloads (
          model VARCHAR(64) NOT NULL,
          id VARCHAR(255) NOT NULL,
          payload JSONB NOT NULL,
          grant_id VARCHAR(255) NULL,
          uid VARCHAR(255) NULL,
          user_code VARCHAR(255) NULL,
          expires_at TIMESTAMPTZ(3) NULL,
          consumed_at TIMESTAMPTZ(3) NULL,
          PRIMARY KEY (model, id)
        )`,
        `CREATE INDEX oidc_grant ON oidc_payloads (grant_id)`,
        `CREATE INDEX oidc_uid ON oidc_payloads (uid)`,
        `CREATE INDEX oidc_user_code ON oidc_payloads (user_code)`,
        `CREATE INDEX oidc_expires ON oidc_payloads (expires_at)`,
        `CREATE TABLE outbox (
          id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          type VARCHAR(64) NOT NULL,
          payload JSONB NOT NULL,
          created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          attempts INT NOT NULL DEFAULT 0,
          next_attempt_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          delivered_at TIMESTAMPTZ(3) NULL,
          failed_at TIMESTAMPTZ(3) NULL,
          last_error VARCHAR(1024) NULL
        )`,
        `CREATE INDEX outbox_pending ON outbox (delivered_at, failed_at, next_attempt_at)`,
        `CREATE TABLE offline_events (
          id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          server_id CHAR(36) NOT NULL,
          customer_id VARCHAR(64) NOT NULL,
          type VARCHAR(32) NOT NULL,
          sub CHAR(36) NOT NULL,
          sid VARCHAR(64) NOT NULL,
          occurred_at TIMESTAMPTZ(3) NOT NULL,
          received_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
          payload JSONB NOT NULL,
          CONSTRAINT offline_events_dedupe UNIQUE (server_id, sid, type, occurred_at)
        )`,
        `CREATE INDEX offline_events_sub ON offline_events (sub)`,
        `CREATE TABLE offline_periods (
          id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          server_id CHAR(36) NOT NULL,
          customer_id VARCHAR(64) NOT NULL,
          started_at TIMESTAMPTZ(3) NOT NULL,
          ended_at TIMESTAMPTZ(3) NOT NULL
        )`,
        `CREATE INDEX offline_periods_customer ON offline_periods (customer_id, started_at)`,
      ],
      // SQLite: TEXT timestamps in UTC ('YYYY-MM-DD HH:MM:SS.mmm', compared as text), INTEGER booleans,
      // TEXT holding JSON. Lengths are not enforced, as SQLite ignores them.
      sqlite: [
        `CREATE TABLE customers (
          id TEXT NOT NULL PRIMARY KEY,
          name TEXT NOT NULL,
          offline_login INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
        )`,
        `CREATE TABLE licenses (
          id TEXT NOT NULL PRIMARY KEY,
          customer_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          expires_at TEXT NULL,
          max_sessions INTEGER NOT NULL DEFAULT 1,
          lease_grace_seconds INTEGER NOT NULL DEFAULT 259200,
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          CONSTRAINT licenses_customer UNIQUE (customer_id),
          CONSTRAINT licenses_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE oauth_clients (
          client_id TEXT NOT NULL PRIMARY KEY,
          customer_id TEXT NOT NULL,
          client_secret TEXT NOT NULL,
          audience TEXT NOT NULL,
          redirect_uris TEXT NOT NULL,
          post_logout_redirect_uris TEXT NOT NULL,
          backchannel_logout_uri TEXT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          CONSTRAINT oauth_clients_customer UNIQUE (customer_id),
          CONSTRAINT oauth_clients_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE accounts (
          id TEXT NOT NULL PRIMARY KEY,
          customer_id TEXT NOT NULL,
          email TEXT NOT NULL,
          name TEXT NOT NULL DEFAULT '',
          password_hash TEXT NOT NULL,
          credentials_version INTEGER NOT NULL DEFAULT 1,
          disabled INTEGER NOT NULL DEFAULT 0,
          sync_version INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          CONSTRAINT accounts_email UNIQUE (email),
          CONSTRAINT accounts_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE INDEX accounts_sync ON accounts (customer_id, sync_version)`,
        `CREATE TABLE counters (
          name TEXT NOT NULL PRIMARY KEY,
          value INTEGER NOT NULL
        )`,
        `INSERT INTO counters (name, value) VALUES ('account_sync', 0)`,
        `CREATE TABLE customer_servers (
          id TEXT NOT NULL PRIMARY KEY,
          customer_id TEXT NOT NULL,
          blocked INTEGER NOT NULL DEFAULT 0,
          first_contact_at TEXT NOT NULL,
          last_contact_at TEXT NOT NULL,
          last_drift_ms INTEGER NULL,
          CONSTRAINT customer_servers_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE INDEX customer_servers_customer ON customer_servers (customer_id)`,
        `CREATE TABLE server_account_links (
          server_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          first_login_at TEXT NOT NULL,
          latest_login_at TEXT NOT NULL,
          PRIMARY KEY (server_id, account_id),
          CONSTRAINT links_server_fk FOREIGN KEY (server_id) REFERENCES customer_servers(id),
          CONSTRAINT links_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
        )`,
        `CREATE TABLE sessions (
          id TEXT NOT NULL PRIMARY KEY,
          account_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          license_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          grant_id TEXT NULL,
          ofk TEXT NULL,
          origin TEXT NOT NULL DEFAULT 'central' CHECK (origin IN ('central', 'offline')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
          revoked_reason TEXT NULL,
          auth_time TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT NULL,
          CONSTRAINT sessions_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id)
        )`,
        `CREATE INDEX sessions_account_status ON sessions (account_id, status, created_at)`,
        `CREATE INDEX sessions_license_status ON sessions (license_id, status)`,
        `CREATE INDEX sessions_grant ON sessions (grant_id)`,
        `CREATE TABLE oidc_payloads (
          model TEXT NOT NULL,
          id TEXT NOT NULL,
          payload TEXT NOT NULL,
          grant_id TEXT NULL,
          uid TEXT NULL,
          user_code TEXT NULL,
          expires_at TEXT NULL,
          consumed_at TEXT NULL,
          PRIMARY KEY (model, id)
        )`,
        `CREATE INDEX oidc_grant ON oidc_payloads (grant_id)`,
        `CREATE INDEX oidc_uid ON oidc_payloads (uid)`,
        `CREATE INDEX oidc_user_code ON oidc_payloads (user_code)`,
        `CREATE INDEX oidc_expires ON oidc_payloads (expires_at)`,
        `CREATE TABLE outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          delivered_at TEXT NULL,
          failed_at TEXT NULL,
          last_error TEXT NULL
        )`,
        `CREATE INDEX outbox_pending ON outbox (delivered_at, failed_at, next_attempt_at)`,
        `CREATE TABLE offline_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          type TEXT NOT NULL,
          sub TEXT NOT NULL,
          sid TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          payload TEXT NOT NULL,
          CONSTRAINT offline_events_dedupe UNIQUE (server_id, sid, type, occurred_at)
        )`,
        `CREATE INDEX offline_events_sub ON offline_events (sub)`,
        `CREATE TABLE offline_periods (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL
        )`,
        `CREATE INDEX offline_periods_customer ON offline_periods (customer_id, started_at)`,
      ],
    },
  },
  {
    version: 2,
    name: 'hash client secrets',
    statements: {
      mariadb: [
        // Same format as hashClientSecret() in passwords.js: `sha256:` + lowercase hex.
        `UPDATE oauth_clients SET client_secret = CONCAT('sha256:', SHA2(client_secret, 256)) WHERE client_secret NOT LIKE 'sha256:%'`,
      ],
      postgres: [hashPlainClientSecrets],
      sqlite: [hashPlainClientSecrets],
    },
  },
  {
    // multi-site-customers (design M3, M4, M6). Offline session rows use the existing
    // sessions.origin = 'offline' (M5), so sessions gains no column.
    version: 3,
    name: 'customer sites',
    statements: {
      mariadb: [
        // M3: back-channel URI per site, set only by the operator. NULL = fall back to the client's URI.
        `ALTER TABLE customer_servers ADD COLUMN backchannel_logout_uri VARCHAR(512) NULL`,
        // M4: outbox rows target the site of the revoked session.
        `ALTER TABLE outbox ADD COLUMN server_id CHAR(36) NULL`,
        `UPDATE outbox o JOIN sessions s ON s.id = JSON_VALUE(o.payload, '$.sid')
           SET o.server_id = s.server_id
         WHERE o.server_id IS NULL AND o.type = 'session.revoked'`,
        `UPDATE outbox SET server_id = JSON_VALUE(payload, '$.serverId') WHERE server_id IS NULL AND type = 'session.revoked'`,
        `CREATE INDEX outbox_server_pending ON outbox (server_id, delivered_at, failed_at)`,
        // M6: journal time rebased by the measured drift. Rows from before have no drift to apply.
        `ALTER TABLE offline_events ADD COLUMN effective_at DATETIME(3) NULL`,
        `UPDATE offline_events SET effective_at = occurred_at WHERE effective_at IS NULL`,
      ],
      postgres: [
        `ALTER TABLE customer_servers ADD COLUMN backchannel_logout_uri VARCHAR(512) NULL`,
        `ALTER TABLE outbox ADD COLUMN server_id CHAR(36) NULL`,
        `UPDATE outbox o SET server_id = s.server_id FROM sessions s
         WHERE s.id = o.payload->>'sid' AND o.server_id IS NULL AND o.type = 'session.revoked'`,
        `UPDATE outbox SET server_id = payload->>'serverId' WHERE server_id IS NULL AND type = 'session.revoked'`,
        `CREATE INDEX outbox_server_pending ON outbox (server_id, delivered_at, failed_at)`,
        `ALTER TABLE offline_events ADD COLUMN effective_at TIMESTAMPTZ(3) NULL`,
        `UPDATE offline_events SET effective_at = occurred_at WHERE effective_at IS NULL`,
      ],
      sqlite: [
        `ALTER TABLE customer_servers ADD COLUMN backchannel_logout_uri TEXT NULL`,
        `ALTER TABLE outbox ADD COLUMN server_id TEXT NULL`,
        `UPDATE outbox SET server_id = (SELECT s.server_id FROM sessions s WHERE s.id = json_extract(outbox.payload, '$.sid'))
         WHERE server_id IS NULL AND type = 'session.revoked'`,
        `UPDATE outbox SET server_id = json_extract(payload, '$.serverId') WHERE server_id IS NULL AND type = 'session.revoked'`,
        `CREATE INDEX outbox_server_pending ON outbox (server_id, delivered_at, failed_at)`,
        `ALTER TABLE offline_events ADD COLUMN effective_at TEXT NULL`,
        `UPDATE offline_events SET effective_at = occurred_at WHERE effective_at IS NULL`,
      ],
    },
  },
];
