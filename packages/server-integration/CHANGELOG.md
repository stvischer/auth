# Changelog

## 0.1.0-alpha.2 (2026-12-22)

First version on npmjs.com; it installs without a token. The changes below were already in the 0.1.0-alpha.1 build on GitHub Packages.

### Features

- **Framework drivers.** Express 5, Fastify 5, Koa 2/3 and Fetch-API handlers on Node, including Hono 4/5, now have drivers. They are subpath exports of the package: `@stvischer/auth-server/express`, `/fastify`, `/koa` and `/fetch`.
  - Each driver mounts the `/auth/*` endpoints and offers a `requireAuth` route guard. It also attaches the session events WebSocket. With `@fastify/websocket`, `/auth/events` becomes a Fastify WebSocket route.
  - Drivers contain no auth logic. Status codes, headers and bodies come from the core and match plain `http`, and a conformance suite checks this for every driver.
  - Request bodies that a framework parser already read are accepted. A body that other middleware drained is answered with `400 invalid_request`.
  - The client IP comes from the connection and `trustedProxies` only. Framework settings such as Express `trust proxy` are ignored.
  - The frameworks are optional peer dependencies. No driver loads its framework itself.
- `verifyAuthorization(headerValue)` checks an `Authorization` header value directly. `verifyRequest(req)` is unchanged.

### Changes

- **Offline login honours the central switch.** Offline login and storing password hashes now need both the server's `offlineLogin` option and the customer's `client.offlineLogin` at the license server. The server learns the central switch from the lease claim `offline_login`, from the `offline_login` field of each relayed login and from a `403 offline_login_disabled` on the account sync. The last known value survives a restart. When no signal has arrived, for example with an older license server, only the local option counts.
  - **Behaviour change:** a server running with `offlineLogin: true` for a customer whose central switch is off deletes all stored password hashes and refuses offline logins with `central_login_unavailable`. Before, it stored hashes and allowed offline logins, while the account sync failed with `403`. Check affected customers before updating: their log shows `account sync failed` with `403`.
  - `/auth/status` now reports `offlineLogin` as the effective state and adds `centralOfflineLogin` (`value`, `source`, `at`).
- `handle(req, res)` now runs on an internal, framework-neutral request/response layer. Its behaviour is unchanged.

## 0.1.0-alpha.1 (2026-12-21)

First alpha of the package that a customer's Node server installs to take part in central auth. It is meant for a pilot. Options and endpoints may still change before 1.0.

### Requirements

- Node.js 22.5 or later. It uses the built-in `node:sqlite` for the offline credential store.
- Redis is optional. It is needed when several instances run behind a load balancer.
- A license server of the same release (`@stvischer/license-server` 0.1.0-alpha.1), with a client and a license set up for this customer.
- Works with plain Node `http`. There are no framework adapters yet.

### Features

- **Login:** the package serves the login form for Authorization Code + PKCE and relays the credentials to the license server with the customer's client credentials and this server's UUID.
- **Tokens:** refresh and logout are relayed to the license server. `verifyRequest` validates access tokens on API calls.
- **Back-channel logout:** a logout arrives within about a second over the session events WebSocket. API calls of a revoked session get `401 session_revoked`.
- **Offline fallback:** a health check with a circuit breaker switches to offline mode when the license server is unreachable.
  - Running sessions continue with short-lived offline tokens. These are bound to a non-extractable key in the browser.
  - **Offline login** (opt-in with `offlineLogin`) works for users who have logged in online at this server before. It checks passwords against a local store: argon2id, AES-256-GCM, bound to this server.
  - All offline operation needs a valid signed license lease. Without one, it stops with `503 license_unavailable`.
  - After recovery, the offline journal is uploaded. Sessions from an offline login are asked to sign in again after `reauthGraceSeconds`.

### Security

- **`trustedProxies`:** `X-Forwarded-For` is read only when the request comes from a listed proxy (IP, CIDR or `loopback`). Without it, the connection address counts. Set this option when the server runs behind a reverse proxy, otherwise all users share the proxy's rate limit. An ignored header is logged once.
- **Bounded rate-limit table:** the per-IP rate limiter has a fixed size, so many distinct addresses cannot exhaust memory.

### Known limitations

- **One site per customer.** Several servers of the same customer share one back-channel URI at the license server, and a token from one of them is accepted at the others.
- **Offline login reveals whether a user has logged in at this server before.** An unknown user gets "first sign-in needs the central login service" (503) immediately; a known user with a wrong password gets 401 after the password check. Enable `offlineLogin` only where logins during outages are needed.
- **Use a long random `offlineStoreKey`.** The store key is turned into the encryption key with HKDF, which does no key stretching. The minimum is 16 characters; use at least 32 random bytes, for example `openssl rand -hex 32`.
- **Single session during an outage holds per server only.** The newest login wins once the journal is uploaded. Revocations at the license server (suspended license, disabled account) reach an offline server only after recovery.
- **Tested on Linux only.** macOS and Windows/WSL2 are untested.
