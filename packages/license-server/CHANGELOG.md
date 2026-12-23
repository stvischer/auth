# Changelog

## 0.1.0-alpha.2 (2026-12-22)

First version on npmjs.com; it installs without a token. The changes below were already in the 0.1.0-alpha.1 build on GitHub Packages.

### Features

- **More databases.** Besides MariaDB 11.4+, the license server now runs on MySQL 8.4+, PostgreSQL 15+ and SQLite (built-in `node:sqlite`). The scheme of `DATABASE_URL` picks the database: `mariadb://`, `mysql://`, `postgres://`/`postgresql://` or `sqlite:/path/file.db`. For `mariadb://` and `mysql://` the server's version decides between MariaDB and MySQL, so a MariaDB behind `mysql://` keeps working.
- **PostgreSQL needs `pg`.** It is an optional peer dependency and is loaded only for `postgres://` URLs: `npm install pg`.
- **SQLite is for one instance only** (development, tests, small installations). Several license server instances need MariaDB, MySQL or PostgreSQL.
- **Version check at startup.** A database server older than the minimum version stops the start before any migration runs.
- **`createDatabase(url)`** connects to any of these databases and is what `migrate`, `transaction` and the `admin` functions take.
- Existing MariaDB installations need no configuration change.

### Breaking changes

- **`createPool` is deprecated and now asynchronous.** It is an alias of `createDatabase` and returns a promise of the database object, not a `mariadb.Pool`. Code that called `createPool(url).query(…)` or used methods of the MariaDB pool (`getConnection`, `end` still exists) must switch to `await createDatabase(url)` with `query` and `transaction`. The exported types change accordingly.

### Fixes

- **Several instances sharing one `KEYS_DIR` no longer race on `keys.json`.** Every change to the file (creating the first key, pruning retired keys, `keys rotate`) now runs under `keys.json.lock`. Instances that start together on an empty directory get the same key, instead of each signing with its own while only one ends up in the file. Pruning at startup can no longer undo a rotation, and two writes in one process no longer share a temporary file. A lock left by a crashed process is removed after 30 seconds.
- **Seeding again no longer undoes changes made with the CLI.** For an existing customer, `seed` (without `--if-empty`) used to reset the license status, expiry date and lease grace period and the customer's offline login switch to the file's values, so a suspended license became active again. These are now set only when a customer is created. Customer name, `maxSessions` and the client (secret, audience, back-channel URI) are still updated from the file.

### Changes

- **The license lease carries the offline login switch.** Every lease now has the boolean claim `offline_login`, `true` when offline login is enabled for the customer. Customer servers from the same release use it to stop offline logins and delete stored password hashes when the switch is off, also during an outage. Older customer servers ignore the claim.
- **Migration 3 (customer sites)** runs at startup on every database. It adds `customer_servers.backchannel_logout_uri` (empty at first), `outbox.server_id` with the index `outbox_server_pending`, and `offline_events.effective_at`. Pending `session.revoked` events get the server of their session, or the `serverId` in the event if the session is gone; `effective_at` starts as `occurred_at`. No data is removed. Offline sessions keep using `sessions.origin`.

## 0.1.0-alpha.1 (2026-12-21)

First alpha of the central license and auth server. It is meant for a pilot with a small number of customers. Interfaces and the database schema may still change before 1.0.

### Requirements

- Node.js 22.5 or later, MariaDB 11.4 or later (InnoDB). Redis is optional, for publishing session events.
- Database migrations run automatically at startup. `license-server migrate` runs them on their own.

### Features

- **OIDC issuer for all customers:** discovery, JWKS, and ES256 access tokens. Signing keys rotate with `license-server keys rotate`, and a retired key stays published for `keyRotationOverlapSeconds`.
- **Token endpoint for customer servers only:** the password relay grant and refresh. Each customer server authenticates with its client credentials and its server UUID (`X-Server-Id`). Browsers never talk to this server.
- **Refresh tokens:** they rotate on every refresh. Reusing an old refresh token revokes the whole session.
- **Single session per account:** a login revokes older sessions beyond the license's `maxSessions` (default 1). A transactional outbox delivers a signed back-channel logout to the customer server, retries with backoff and alerts on repeated failures. Revocations are also published on Redis when it is configured.
- **License checks:** every login and refresh checks the account, the customer and the license.
- **Offline support for customer servers:** a signed license lease per server, the accounts linked to that server, and journal upload after an outage (last login wins).
- **Server identity:** each customer server's UUID is registered on first contact. An unknown UUID or clock drift raises an alert.
- **Operator CLI:** seed file with `${VAR}` expansion; accounts (add, password, disable, enable); servers (list, block, unblock); licenses (show, suspend, resume, grace, expire); per-customer offline login.
- **Monitoring:** `/healthz`, and Prometheus metrics at `/metrics`.

### Security

- **Client secrets are stored only as SHA-256 hashes** (`sha256:<hex>`) and compared in constant time. Plain-text secrets left by older installations are hashed by migration 2. Use long random secrets, for example `openssl rand -hex 32`.
- **`/metrics` is off by default.** Set `METRICS_TOKEN` (at least 32 characters), and scrapers then send `Authorization: Bearer <token>`.
- **Rate limits** apply per account, per end-user IP and per customer server. The end-user IP reported by a customer server is used only when it is a valid IP.
- **Passwords** are hashed with argon2id. Logins for unknown accounts take the same time as for known ones.
- **https is required** for the issuer and every registered URI. Plain http is allowed only on `*.localhost` with `ALLOW_INSECURE_LOCALHOST=true`, for development.

### Known limitations

- **One site per customer.** Several customer servers of the same customer share one back-channel URI, and tokens are not bound to a site. Multi-site support is planned (`multi-site-customers`).
- **The per-account login limit counts by email address across all customers.** Many wrong passwords sent through one customer's server can block an account of another customer for the length of the window (default: 10 attempts per minute).
- **`/healthz` returns the database error message** when the database is unreachable. Do not expose `/healthz` publicly.
- **Clock-drift alerts rely on the time a customer server reports about itself** (`X-Server-Time`). A compromised customer server can hide its drift or trigger false alerts. Drift does not affect token validation.
- **Tested on Linux only.** macOS and Windows/WSL2 are untested.
