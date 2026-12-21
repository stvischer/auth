## 0. Decisions before coding

- [x] 0.1 Confirm the npm scope/registry, the customer server framework(s), and the client environments (design.md open questions 1–2)
- [x] 0.2 Confirm account scope and the "always displace vs. ask the user" behaviour (open questions 3–4)

## 1. Repository and package setup

- [x] 1.1 Create the root `package.json` with npm workspaces for `packages/*`, Node ≥ 20 in `engines`, and the root marked `private`
- [x] 1.2 Scaffold `packages/license-server`, `packages/server-integration` and `packages/client`, each with its own `package.json` (`"type": "module"`, `exports`, `files`, version 0.1.0), README, CHANGELOG and test folder
- [x] 1.3 Add tooling: ESLint (with a rule that forbids imports between sibling packages), Prettier, `node:test` or Vitest, and `tsc --checkJs --noEmit` for JSDoc types
- [x] 1.4 Add `.d.ts` generation from JSDoc for each package, and check it with `npm pack --dry-run`
- [x] 1.5 Write `docs/protocol.md`: token claims (including `srv`), the `X-Server-Id` header, the password relay grant, `session.revoked` event, WebSocket messages, close codes 4001/4401, error codes `session_revoked` and `central_unavailable`. Add a `protocol.js` constants file to each package
- [x] ~~1.6 Add docker-compose for local MariaDB and Redis~~ Replaced by the `sandbox/` stack of change `test-environment`; leave unchecked and drop at archive
- [x] 1.7 Add a CI workflow under `.github/workflows` with a job per package that runs `npm ci && npm test` inside that package folder alone, plus a joint job for contract and E2E tests
- [x] 1.8 Add per-package release/publish (for example a tag `auth-client@x.y.z` that publishes only that package)
- [x] 1.9 Make every timer in design D4/D11 a configuration option with the documented default (access-token TTL, offline token lifetime, lease grace and fetch interval, health-check interval and thresholds, `offlineSessionMaxAge`, re-auth grace), and list them in each package README
- [x] 1.10 Add a development flag (`allowInsecureLocalhost`) to the license server and `@<scope>/auth-server` that permits `http://` issuer and redirect URIs only for `*.localhost` hosts, off by default, with a startup warning when on

## 2. License server: data model

- [x] 2.1 Add DB migrations for accounts (argon2id hashes, `credentials_version`), customers, licenses (`status`, `expires_at`, `max_sessions` default 1), OAuth clients, customer servers (UUID, customer, blocked flag, first and last contact), server–account links (UUID, `sub`, first and latest login), sessions and refresh tokens
- [x] 2.2 Add a seeding CLI to create a customer, its license, its OAuth client (client secret, audience, back-channel URI) and accounts, and to list and block customer server UUIDs

## 3. License server: OIDC provider

- [x] 3.1 Integrate a certified OIDC provider library with a MariaDB adapter (own implementation of the adapter interface, plus a cleanup job for expired rows)
- [x] 3.2 Configure discovery, JWKS with ES256 keys, and key rotation that keeps an overlap period
- [x] 3.3 Register customer clients as confidential clients with only the password relay grant and `refresh_token`; reject authorization requests from them
- [x] 3.4 Implement the password relay grant as a custom grant type: client authentication, `X-Server-Id` check and first-use registration of the UUID (reject blocked or foreign UUIDs), credential check, rate limiting per account, end-user IP and server UUID, and writing the server–account link
- [x] 3.5 Issue JWT access tokens with `sid`, `customer_id`, `license_id`, `auth_time`, `srv` (server UUID), `ofk` (offline key thumbprint relayed by the customer server), per-customer `aud` and a configurable TTL (default 5 min)
- [x] 3.6 Implement refresh token rotation and reuse detection that revokes the session; require client credentials and `X-Server-Id` on refresh
- [x] 3.7 Add tests for the oidc-provider spec scenarios and the license-server side of the customer-server-login spec (relay grant, server UUID handling, server–account links)

## 4. License server: license validation

- [x] 4.1 Check license and customer membership at login
- [x] 4.2 Re-check the license on every refresh
- [x] 4.3 Make license suspension/expiry revoke all sessions with reason `license_invalid`
- [x] 4.4 Add tests for the license-validation spec scenarios

## 5. License server: single-session enforcement

- [x] 5.1 Implement the atomic login transaction with a per-account row lock: revoke the oldest sessions beyond `max_sessions`, then create the new session
- [x] 5.2 Implement explicit logout (revoke with reason `logout`)
- [x] 5.3 Add a transactional outbox so `session.revoked` events are published only after commit
- [x] 5.4 Add tests: second login supersedes the first, concurrent logins leave exactly one session, refresh of a superseded session fails


## 6. License server: back-channel, leases and sync

- [x] 6.1 Add back-channel delivery from the outbox: signed logout token POSTed to the customer's `backchannel_logout_uri`, retry with backoff, alert on repeated failure
- [x] 6.2 Add the license lease endpoint: signed JWT with `srv`, `status`, `max_sessions`, `accounts_version`, expiry = per-license grace period (default 72 h), only for the authenticated customer
- [x] 6.3 Add the account sync endpoint `/sync/accounts?since=`: incremental, only accounts linked to the calling server UUID, disabled flag, claims and `credentials_version`, never hashes, only when `offlineLogin` is enabled
- [x] 6.4 Add the offline journal endpoint `/sync/offline-events`: store for audit with the server UUID, apply "last login wins" across central and offline sessions, revoke the older side
- [x] 6.5 Add alerts and metrics for long or repeated offline periods per customer, and for customer server clock drift
- [x] 6.6 Add tests for lease, sync and journal scenarios (license-validation and offline-fallback specs)

## 7. Server integration: online path

- [x] 7.1 Implement configuration through OIDC discovery (issuer, audience, client credentials, required `SERVER_ID` UUID validated at start), with defaults for the fallback settings, and send `X-Server-Id` on every call to the license server
- [x] 7.2 Build a framework-neutral core (`verifyRequest`, endpoint handlers) plus an adapter for the chosen framework, and document plain `http` usage
- [x] 7.3 Add JWT validation: JWKS cache persisted to disk, rate-limited refetch for unknown `kid`, `iss`/`aud`/`exp` checks, 30 s leeway. Also accept own offline tokens
- [x] 7.4 Add the back-channel logout endpoint: verify the logout token and add `sid` to the denylist
- [x] 7.5 Add the denylist and per-`sub` cutoff store: in-memory with disk snapshot, plus a Redis adapter
- [x] 7.6 Return `401` with `WWW-Authenticate: Bearer error="session_revoked"` for denylisted or cut-off sessions
- [x] 7.7 Add the WebSocket endpoint `/auth/events`: first-message auth with a 10 s timeout, subscription by `sid`, ping/pong every 30 s, `session.revoked` + close 4001, immediate revoke on subscribe with a dead `sid`
- [x] 7.8 Add Redis pub/sub fan-out for revocations and WebSocket events across instances
- [x] 7.9 Add the login front: `/auth/authorize` with PKCE S256, `state`, same-origin or configured `redirect_uri`, a minimal themable login form, rate limiting per account and IP; relay the credentials and `ofk` with the password relay grant; single-use 60 s authorization codes; `/auth/token` for code exchange and relayed refresh; `/auth/logout` relayed
- [x] 7.10 Add the local credential store: store adapter interface, SQLite default in the state directory (driver per design open question 9), argon2id hashing on the customer server with a 24-byte salt (16 random bytes, stored, plus the first 8 bytes of `SERVER_ID`, not stored), hashes encrypted with AES-256-GCM (HKDF-derived key from the store key, fresh nonce per record, server UUID + `sub` as AAD), wipe the store at start when `SERVER_ID` changed; create the user at first relay login and refresh on later ones when `offlineLogin` is on
- [x] 7.11 Add tests: no plaintext password reaches the store, the state directory or the logs; same password gives different stored values; a record doesn't verify under another `SERVER_ID` or decrypt under another `sub`
- [x] 7.12 Add tests for the server-integration, session-events and customer-server-login spec scenarios (including two instances with one Redis)

## 8. Server integration: offline fallback

- [x] 8.1 Add the circuit breaker health check against the license server (15 s interval, 3 failures → offline, 2 successes → online), `GET /auth/status`, and mode push over the WebSocket. Creating the integration must not wait for discovery: it starts from cached state or empty, and retries discovery in the background
- [x] 8.2 Add the lease manager: hourly fetch, signature check, persist to disk, refuse future `iat`, gate all offline operations on a valid active lease
- [x] 8.3 Generate and persist the customer server's own offline signing key. Issue offline access tokens (`iss` = customer server, `amr: ["offline"]`, 15 min)
- [x] 8.4 Answer refreshes at `/auth/token` with `503 central_unavailable` while offline. Add offline continuation at `POST /auth/offline/token`: verify the central token (expiry ignored), the `ofk` proof (`htm`, `htu`, `iat`, `jti` replay cache), the `sid` not revoked, `auth_time` within `offlineSessionMaxAge`. Return `409 central_available` when online
- [x] 8.5 Add the account sync worker (opt-in `offlineLogin`): incremental pull of the stored users' status, delete a user's hash when disabled or when `credentials_version` changed, delete all hashes when `offlineLogin` is switched off
- [x] 8.6 Add the offline path of the login front: in offline mode `/auth/authorize` checks the password against the credential store (clear error for users never stored), and `/auth/token` issues offline tokens
- [x] 8.7 Add the offline single-session manager: an offline login revokes the account's older sessions, sets the cutoff and pushes `session.revoked`
- [x] 8.8 Add the offline journal and recovery: upload on reconnect, stop renewing offline tokens after recovery, `reauth_required` after the grace time (default 10 min)
- [x] 8.9 Add tests for all offline-fallback spec scenarios, including restart while offline and expired lease

## 9. Client library

- [x] 9.1 Implement the dependency-free event bus (`on` returning unsubscribe, `once`, `off`, `'*'`, listener errors isolated and reported as `error`) with unit tests
- [x] 9.2 Implement login with Authorization Code + PKCE against the customer server's `/auth/authorize` and `/auth/token` (configured with `serverUrl`, never the license server). Generate a non-extractable ES256 offline key and send its thumbprint. Token storage: in-memory access token, pluggable refresh-token adapter
- [x] 9.3 Implement the request function that attaches the bearer token and rejects with `NotAuthenticated` when logged out
- [x] 9.4 Implement proactive refresh, plus a single shared refresh call and one retry on `401 invalid_token`
- [x] 9.5 Implement offline continuation: on `central_unavailable` from `/auth/token`, use `/auth/offline/token` with the key proof. Go back to central refresh when the mode is `online`. Handle `reauth_required`
- [x] 9.6 Implement the session events WebSocket client on the customer server: auth message, reconnect with backoff (cap 30 s), no reconnect after 4001, handle `mode` messages
- [x] 9.7 Unify forced-logout handling (WebSocket message, `401 session_revoked`, `invalid_grant`): clear tokens, reject pending requests, emit `forcedLogout` exactly once
- [x] 9.8 Implement `logout()` through the customer server's `/auth/logout`, emitting `loggedOut`
- [x] 9.9 Wire all state changes to the event bus (`authenticated`, `tokenRefreshed`, `forcedLogout`, `loggedOut`, `connection`, `modeChanged`, `reauthRequired`, `error`), emitting after the state has been updated
- [x] 9.10 Add the tab coordinator interface. Browser implementation: leader election with Web Locks (`auth-client:<clientId>:leader`), BroadcastChannel messages (`token`, `refreshRequest`/`refreshResult`, `hello`/`state`, session events), takeover with `steal` after 5 s without a reply, re-check when the tab becomes visible. Node implementation: always leader
- [x] 9.11 Run refresh, offline renewal, mode polling and the WebSocket only in the leader. Followers send requests with the shared access token and ask the leader to refresh on 401
- [x] 9.12 Broadcast `authenticated`, `forcedLogout`, `loggedOut`, `modeChanged` and `reauthRequired` so each tab's event bus emits them exactly once. Serialize `login()` across tabs with a login lock
- [x] 9.13 Default browser storage: refresh token and offline `CryptoKey` in IndexedDB, access token in memory only. Fall back to single-tab mode with a `MultiTabUnsupported` warning when the APIs are missing
- [x] 9.14 Add tests for the client-library spec scenarios, run in Node and in a headless browser, including multi-tab tests with several pages of one browser context (open tab, close leader, five tabs refreshing at once, logout in one tab)
- [x] 9.15 Add example UI snippets in the README: `forcedLogout` dialog and a "limited mode" banner on `modeChanged`

## 10. End-to-end and documentation

- [x] 10.1 E2E test: client A logs in, client B logs in with the same credentials, A receives `forcedLogout(superseded)` within 2 s, and A's next API call to the customer server gets `401 session_revoked`
- [x] 10.2 E2E test: with the WebSocket blocked, A is still logged out on its next request or refresh
- [x] 10.3 E2E test: stop the license server. A keeps working via offline continuation, B logs in offline with the same credentials, A is displaced, and the UI receives `modeChanged(offline)`
- [x] 10.4 E2E test: a user who never logged in at customer A can't log in there while the license server is down; after one online login, the same user can
- [x] 10.5 E2E test: restart the license server. The journal is uploaded, A' (continued session) resumes central refresh, and offline-login sessions get `reauthRequired` after the grace time
- [x] 10.6 E2E test: an outage longer than the lease makes offline operation stop with `license_unavailable`
- [x] 10.7 E2E test: three tabs logged in, then a login on a second browser. All three tabs receive `forcedLogout(superseded)`, and the customer server saw only one WebSocket for the old session
- [x] 10.8 Contract test: all three packages agree on the protocol constants and message shapes from `docs/protocol.md`
- [x] 10.9 Install test: `npm pack` each package, install the tarball into an empty project, and import it
- [x] 10.10 Write README docs: architecture overview, onboarding a new customer server, fallback configuration and its security trade-offs, client library usage including multi-tab behaviour
