# @stvischer/license-server

The central license server is an OAuth 2.0 Authorization Server and OpenID Provider built on the certified [`oidc-provider`](https://github.com/panva/node-oidc-provider). It adds per-customer licenses, single-session enforcement and back-channel logout to customer servers, and gives them the lease and account sync they need for offline fallback.

Customer servers (`@stvischer/auth-server`) are its only clients. End-user browsers never talk to it: logins arrive through the **password relay grant** from the customer server's login form. The full protocol is in [`docs/protocol.md`](../../docs/protocol.md).

Requires Node.js 22.5 or later, MariaDB 11.4 or later (InnoDB), and optionally Redis.

## Running

```sh
export DATABASE_URL=mariadb://license:secret@db:3306/license
export ISSUER=https://license.example.com
export KEYS_DIR=/var/lib/license-server/keys
license-server migrate
license-server seed customers.json --if-empty
license-server start
```

`start` applies migrations itself, and seeds `SEED_FILE` when the database is empty. It serves:

- OIDC discovery and JWKS at `/.well-known/openid-configuration` and `/jwks`.
- The token endpoint `/token` (password relay grant and refresh), plus token revocation.
- Sync endpoints for customer servers: `/sync/lease`, `/sync/accounts`, `/sync/offline-events` and `/session/logout`.
- `/healthz` and Prometheus metrics at `/metrics`. `/metrics` is off (404) unless `METRICS_TOKEN` (option `metricsToken`, at least 32 characters, e.g. `openssl rand -hex 32`) is set; scrapers then send `Authorization: Bearer <token>`. The counters name customers and servers, so keep the token out of public config.

Every call from a customer server must carry its client credentials (HTTP Basic) and its `X-Server-Id` UUID.

In code:

```js
import { createLicenseServer } from '@stvischer/license-server';

const server = await createLicenseServer({ issuer, databaseUrl, keysDir, onAlert: (a) => pager.send(a) });
await server.listen(3000);
// server.close() on shutdown
```

### Seed file

```json
{
  "customers": [
    {
      "id": "customer-a",
      "name": "Customer A",
      "license": { "status": "active", "expiresAt": null, "maxSessions": 1, "leaseGracePeriodSeconds": 259200 },
      "client": {
        "clientId": "customer-a",
        "clientSecret": "${CUSTOMER_A_SECRET}",
        "audience": "https://app.customer-a.example",
        "backchannelLogoutUri": "https://app.customer-a.example/auth/backchannel-logout",
        "offlineLogin": true
      },
      "accounts": [{ "email": "alice@customer-a.example", "password": "${ALICE_INITIAL_PASSWORD}", "name": "Alice" }]
    }
  ]
}
```

`${VAR}` is replaced from the environment, so secrets stay out of the file. Client secrets are stored only as a SHA-256 hash (`sha256:<hex>`), so the plain value lives only in the seed environment and on the customer server. Migration 2 hashes secrets that older versions stored in plain text. To look up a hash by hand, use `SELECT CONCAT('sha256:', SHA2('<secret>', 256))`. Seeding skips accounts that already exist. An account belongs to exactly one customer.

### Operator CLI

```text
license-server account add <email> --customer <id> --password <pw> [--name <name>]
license-server account password <email> --password <pw>
license-server account disable|enable <email>        # disable revokes the account's sessions
license-server server list [--customer <id>]          # customer server UUIDs, first/last contact
license-server server block|unblock <uuid>            # blocked servers get 403 server_blocked
license-server license show|suspend|resume <customer> # suspend revokes sessions (reason license_invalid)
license-server license grace <customer> <duration>    # lease grace, e.g. 72h
license-server license expire <customer> <ISO date|now|never>
license-server customer offline-login <customer> on|off
license-server keys rotate                            # new signing key; old one stays in the JWKS for the overlap
```

## Behaviour in brief

- **Single session:** a login locks the account row (`SELECT … FOR UPDATE`). It revokes the oldest sessions beyond the license's `maxSessions` (default 1) with reason `superseded`, and writes the new session, all in one transaction. The revocations go into a transactional outbox.
- **Back-channel logout:** the outbox worker POSTs a signed logout token to each affected customer server. It retries with exponential backoff, alerts after repeated failures, and also publishes the event on Redis (`license:session.revoked`) when configured.
- **License checks:** every login and every refresh checks the account, the customer and the license. An invalid license gives `license_invalid`; on refresh it also revokes the session.
- **Refresh tokens** rotate. Reuse of an old refresh token revokes the whole session (reason `revoked`).
- **Server identity:** a customer server's UUID is registered on first use, scoped to its customer. A new UUID raises an alert, as does clock drift beyond `clockDriftAlertMs`.
- **Offline support:** a signed lease per customer server (`/sync/lease`), the accounts linked to that server (`/sync/accounts`), and journal upload after an outage (`/sync/offline-events`, last login wins).

## Options

| Option | Env (`start`) | Default | Meaning |
| --- | --- | --- | --- |
| `issuer` | `ISSUER` | required | Public issuer URL (https) |
| `databaseUrl` | `DATABASE_URL` | required | `mariadb://…` |
| `keysDir` | `KEYS_DIR` | required | Signing key set (`keys.json`), created on first start |
| `redisUrl` | `REDIS_URL` | none | Publish session events on Redis |
| `allowInsecureLocalhost` | `ALLOW_INSECURE_LOCALHOST` | `false` | Development only: allow `http://` on `*.localhost`. Logs a warning |
| `rateLimits` | | account 10/min, IP 30/min, server 600/min | Login rate limits |
| `offlineAlerts` | | long > 1 h; 3 outages in 24 h | When reported offline periods raise alerts |
| `onAlert`, `log` | | `log` / console | Alert and log hooks; alerts go to the log as `ALERT {…}` unless `onAlert` is given |

### Timers

| Option | Env | Default | What it controls |
| --- | --- | --- | --- |
| `accessTokenTtlSeconds` | `ACCESS_TOKEN_TTL_S` | 300 (5 min) | Access token lifetime; bounds how long a revoked token works where the denylist is unavailable |
| `idTokenTtlSeconds` | | 300 | ID token lifetime |
| `refreshTokenTtlSeconds` | `REFRESH_TOKEN_TTL_S` | 1209600 (14 days) | Refresh token lifetime (rotating) |
| `defaultLeaseGraceSeconds` | `LEASE_GRACE_PERIOD_S` | 259200 (72 h) | Lease lifetime for licenses seeded without `leaseGracePeriodSeconds`: how long a customer server may run offline |
| `keyRotationOverlapSeconds` | `KEY_ROTATION_OVERLAP_S` | 86400 | How long a retired signing key stays in the JWKS |
| `outboxPollIntervalMs` | `OUTBOX_POLL_INTERVAL_MS` | 500 | Outbox polling (commits also wake the worker immediately) |
| `backchannel.baseMs` / `maxMs` | | 1000 / 300000 | Back-channel retry backoff |
| `backchannel.alertAfterAttempts` / `maxAttempts` | | 5 / 30 | Alert, then give up |
| `backchannel.timeoutMs` | | 5000 | Back-channel request timeout |
| `clockDriftAlertMs` | `CLOCK_DRIFT_ALERT_MS` | 30000 | Alert when a customer server's `X-Server-Time` drifts more |
| `cleanupIntervalSeconds` | | 300 | Removal of expired OIDC rows |

The license's lease grace period can also be set per customer with `license grace`.

## Development

```sh
npm test   # DB tests need TEST_DATABASE_URL, Redis tests TEST_REDIS_URL; skipped otherwise
```

The test database user must be allowed to create databases. Each test file uses its own database. For example:

```sh
docker run -d --name auth-test-mariadb -e MARIADB_ROOT_PASSWORD=test -p 33306:3306 mariadb:11.4
export TEST_DATABASE_URL=mariadb://root:test@127.0.0.1:33306/license_test
```

`oidc-provider` is pinned to an exact version. The refresh grant wrapper uses two of its internal modules (`lib/helpers/grants.js` and `lib/actions/grants/refresh_token.js`), so check them before upgrading.

This package works on its own: it must not import from sibling packages.
