// Schema migrations, applied in order and recorded in `schema_migrations`.
// Never edit a released migration: add a new one.

/** @type {{ version: number, name: string, statements: string[] }[]} */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'initial schema',
    statements: [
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
  },
  {
    version: 2,
    name: 'hash client secrets',
    statements: [
      // Same format as hashClientSecret() in passwords.js: `sha256:` + lowercase hex.
      `UPDATE oauth_clients SET client_secret = CONCAT('sha256:', SHA2(client_secret, 256)) WHERE client_secret NOT LIKE 'sha256:%'`,
    ],
  },
];
