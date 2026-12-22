# sandbox-customer-server Specification

## Purpose

The sandbox's reference customer server: a plain Node `http` app that mounts `@stvischer/auth-server`, protects a demo API, serves the demo app and the client library, and reports health.

## Requirements

### Requirement: One customer server, configured from the environment
The sandbox SHALL run customer A and customer B from the same customer-server code in `sandbox/customer-server/`. Every per-customer setting (server UUID, issuer URL, public URL, client id and secret, instance name, state directory, `offlineLogin`, offline store key, Redis URL, timing values) MUST come from environment variables. The audience MUST be derived from the origin of the public URL.

#### Scenario: Two customers from one code base
- **WHEN** the stack is up
- **THEN** `customer-a` and `customer-b` run the same entry file, and differ only in their environment

#### Scenario: Missing required setting
- **WHEN** the customer server is started without `ISSUER_URL`
- **THEN** it exits with a non-zero code before listening, and the log names `ISSUER_URL`

#### Scenario: Server UUID from the customer's .env
- **WHEN** the stack is up
- **THEN** customer A and customer B report different `SERVER_ID` values, each equal to the one in its `sandbox/customers/<customer>.env`, and the license server lists both UUIDs for the right customer

#### Scenario: Invalid server UUID
- **WHEN** `SERVER_ID` in `customer-a.env` is not a valid UUID
- **THEN** customer A refuses to start and names `SERVER_ID`

#### Scenario: Offline login without a store key
- **WHEN** `OFFLINE_LOGIN=true` is set but `OFFLINE_STORE_KEY` is empty
- **THEN** the customer server refuses to start and names `OFFLINE_STORE_KEY`

#### Scenario: Secrets are masked in the log
- **WHEN** the customer server starts
- **THEN** the logged configuration shows the issuer, public URL, client id and timing values, and shows the client secret and offline store key only as masked values

### Requirement: Auth endpoints come from `@stvischer/auth-server`
The customer server SHALL hand every request under `/auth/` and every WebSocket upgrade on `/auth/events` to `@stvischer/auth-server`, and SHALL NOT implement any authentication, token, revocation or offline-fallback logic itself. This includes the login form and token endpoints (`/auth/authorize`, `/auth/token`, `/auth/logout`), `/auth/status`, the back-channel logout endpoint, `/auth/events` and `/auth/offline/*`.

#### Scenario: Status reports the central issuer
- **WHEN** the stack is up and the license server is reachable
- **THEN** `GET http://customer-a.localhost/auth/status` returns mode `online` and an issuer equal to the `issuer` in `http://license.localhost/.well-known/openid-configuration`

#### Scenario: Login form
- **WHEN** the demo app starts a login at customer A
- **THEN** the browser shows the login form served by `@stvischer/auth-server` at `http://customer-a.localhost/auth/authorize`

#### Scenario: Back-channel logout through the uplink
- **WHEN** the license server sends a validly signed logout token for a session of customer A to `http://backchannel-a:8081/auth/backchannel-logout`
- **THEN** customer A answers `200`, and a later request with that session's access token is rejected with `session_revoked`

#### Scenario: Session WebSocket
- **WHEN** the demo app opens `ws://customer-a.localhost/auth/events` and sends a valid auth message
- **THEN** it receives a `subscribed` message from `@stvischer/auth-server`

#### Scenario: Upgrade on another path
- **WHEN** a client requests a WebSocket upgrade on any path other than `/auth/events`
- **THEN** the customer server answers `404` and closes the connection

### Requirement: Protected whoami endpoint
The customer server SHALL protect `GET /api/whoami` with `@stvischer/auth-server`'s request verification. On success it MUST return JSON with the token's `sub`, `sid`, `iss`, `amr` (an empty list when the token has none), `srv` (when present), `exp`, the expiry as an ISO time, and the name of the customer-server instance that answered.

#### Scenario: Valid central token
- **WHEN** a logged-in user at customer A calls `GET /api/whoami` with a valid access token
- **THEN** the response is `200` with their `sub` and `sid`, the central issuer, `srv` equal to customer A's `SERVER_ID`, `exp`, and `instance: "customer-a"`

#### Scenario: Offline token
- **WHEN** customer A is offline and a user calls `GET /api/whoami` with an offline access token
- **THEN** the response is `200`, `iss` is customer A's offline issuer and `amr` contains `"offline"`

### Requirement: Protected slow endpoint
The customer server SHALL protect `GET /api/slow?ms=<n>` with `@stvischer/auth-server`'s request verification, check the token before waiting, and answer after `n` milliseconds. `n` MUST be an integer from 0 to 30000; any other value MUST be answered with `400`. When the client disconnects before the wait is over, the server MUST stop waiting.

#### Scenario: Slow call
- **WHEN** a logged-in user calls `GET /api/slow?ms=2000`
- **THEN** the response is `200` after about 2 seconds

#### Scenario: Value out of range
- **WHEN** a logged-in user calls `GET /api/slow?ms=60000`
- **THEN** the response is `400` with `{"error":"invalid_ms"}`, without waiting

#### Scenario: Revoked before waiting
- **WHEN** a user whose session is revoked calls `GET /api/slow?ms=10000`
- **THEN** the response is `401` with `session_revoked` immediately, not after 10 seconds

#### Scenario: Client aborts the call
- **WHEN** the client aborts a running `slow` call
- **THEN** the customer server releases the call's timer, and no response is written for it

### Requirement: Auth errors are passed through unchanged
For every protected `/api/` route, when `@stvischer/auth-server` rejects the request, the customer server SHALL answer with exactly the status, headers and body the package returns, including `WWW-Authenticate`.

#### Scenario: No token
- **WHEN** `GET /api/whoami` is called without an `Authorization` header
- **THEN** the response is `401` with the `WWW-Authenticate` header produced by `@stvischer/auth-server`

#### Scenario: Displaced session
- **WHEN** `GET /api/whoami` is called with the token of a displaced session
- **THEN** the response is `401` with `WWW-Authenticate: Bearer error="session_revoked"`

#### Scenario: Token of the other customer
- **WHEN** a token issued for customer B is sent to customer A's `/api/whoami`
- **THEN** the response is `401` with `error="invalid_token"`

### Requirement: Demo app and client library are served without a build step
The customer server SHALL serve `sandbox/demo-app/` at `/` (with `/` meaning `index.html`) and `packages/client/src` at `/vendor/auth-client/`, read from disk on every request, with a content type matching the file extension and `Cache-Control: no-store`. It MUST NOT serve any file outside these two folders, dotfiles or directory listings.

#### Scenario: Open the demo app
- **WHEN** a browser opens `http://customer-a.localhost/`
- **THEN** it receives `sandbox/demo-app/index.html` as `text/html`

#### Scenario: Load the client library
- **WHEN** the demo app imports `/vendor/auth-client/index.js`
- **THEN** it receives `packages/client/src/index.js` as JavaScript

#### Scenario: Edited client code
- **WHEN** a developer edits a file in `packages/client/src` and reloads the demo app
- **THEN** the browser receives the edited file, without a build step or a customer-server restart

#### Scenario: Path traversal
- **WHEN** a request asks for `/vendor/auth-client/../../../sandbox/compose.yaml`, its percent-encoded form, or a dotfile
- **THEN** the response is `404`, and no file outside the two folders is sent

#### Scenario: Unknown route
- **WHEN** a request matches no endpoint and no file
- **THEN** the response is `404` with `{"error":"not_found"}`

### Requirement: Health check independent of the license server
The customer server SHALL answer `GET /healthz` with `200` as soon as it listens, whatever its auth mode. It MUST start and become healthy while the license server is unreachable, as long as `@stvischer/auth-server` can start from its cached state or from scratch in offline mode.

#### Scenario: License server down at start
- **WHEN** the license server is stopped and customer A is restarted
- **THEN** customer A's `/healthz` returns `200`, and `/auth/status` reports mode `offline` once the health-check threshold is reached

#### Scenario: Offline is not unhealthy
- **WHEN** customer A's `license` link is cut
- **THEN** Compose still reports customer A as healthy, and `sandbox status` shows it as `offline`

### Requirement: Persistent state per customer
Each customer server SHALL keep the state of `@stvischer/auth-server` (offline signing key, JWKS cache, lease, denylist snapshot, credential store, journal) in a named volume for that customer, outside the read-only repository mount. The state MUST survive restarts and `sandbox down`/`up`, and MUST be removed by `sandbox reset`.

#### Scenario: Restart keeps keys and lease
- **WHEN** customer A has fetched a lease and is then restarted by an edit in `packages/server-integration/src`
- **THEN** after the restart it uses the same offline signing key and lease, and offline tokens issued before the restart are still accepted

#### Scenario: Stored users survive a restart
- **WHEN** Alice has logged in online at customer A once, customer A is restarted, and its `license` link is cut
- **THEN** Alice can log in offline at customer A

#### Scenario: Reset clears state
- **WHEN** a developer runs `npm run sandbox -- reset`
- **THEN** customer A starts with no lease, a newly generated offline key and an empty credential store

### Requirement: Quick, clean restarts
On a termination signal the customer server SHALL stop accepting connections, let `@stvischer/auth-server` close its WebSocket connections and flush its state, and exit within 3 seconds.

#### Scenario: Package edit while a client is connected
- **WHEN** a developer edits `packages/server-integration/src` while a demo app tab has an open WebSocket
- **THEN** the customer server restarts within 10 seconds, and the tab's WebSocket reconnects and subscribes again without a page reload

### Requirement: Optional second instance of customer A
With the `multi` Compose profile, the sandbox SHALL run a second customer A instance (`customer-a-2`) from the same code and the same `customer-a.env` (so the same `SERVER_ID`), with the Redis adapters on in both instances, and the proxy SHALL spread customer A's requests, including `/auth/events`, over both instances.

#### Scenario: Requests reach both instances
- **WHEN** the stack runs with the `multi` profile and a logged-in user calls `/api/whoami` several times
- **THEN** the `instance` field shows both `customer-a` and `customer-a-2`

#### Scenario: Revocation crosses instances
- **WHEN** the back-channel logout for a session reaches `customer-a` and that session's WebSocket is held by `customer-a-2`
- **THEN** the client still receives `session.revoked`

### Requirement: Server UUID from the customer's .env file
The server UUID (`SERVER_ID`) MUST come from a per-customer `.env` file (`sandbox/customers/<customer>.env`) and MUST be a valid UUID.

#### Scenario: Server UUID missing
- **WHEN** `SERVER_ID` is not set for customer B
- **THEN** customer B refuses to start and names `SERVER_ID`

### Requirement: Configuration is checked and logged at start
The server MUST refuse to start, with a message naming the variable, when a required variable is missing or malformed, and MUST log its resolved configuration at start with secrets masked.

#### Scenario: Malformed public URL
- **WHEN** the customer server is started with a `PUBLIC_URL` that is not an http(s) URL
- **THEN** it exits with a non-zero code before listening, and the log names `PUBLIC_URL`
