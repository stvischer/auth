## Context

The repository is empty. The target system has three parts:

1. **Central license server**: one instance (cluster) operated by us. It owns user identities, customers and licenses, and it is the authority on credentials: every online login is checked there.
2. **Customer web servers**: every customer runs their own web server, identified by a UUID in its configuration. These servers show the login form to their users, pass the credentials on to the license server, and must reject requests from sessions that are no longer valid. Only while the license server is unreachable do they check credentials themselves, against what they stored when the user last logged in there (D13).
3. **Client library**: used by end-user applications. It handles requests to the customer web server: login, attaching the JWT, refreshing tokens, and reacting to a forced logout.

Hard requirements from the stakeholder:
- Login yields a **JWT**.
- **One active session per set of credentials.** If someone logs in with the same credentials elsewhere, the earlier session is logged out and **receives a signal** (WebSocket preferred).
- Use **OAuth 2.0 and OpenID Connect**.

## Goals / Non-Goals

**Goals:**
- Standard flows wherever they fit: Authorization Code + PKCE between the client library and its customer server, and OIDC discovery, JWKS and JWT access tokens from the license server. The one non-standard step, the customer server relaying credentials to the license server, is a single, narrowly defined grant (D13).
- Every customer server is identified by a UUID from its configuration. It sends the UUID with every call to the license server, and the license server uses it to know which users have logged in through which server (D13).
- Customer servers validate tokens locally (JWKS) and do not call the license server on every request.
- Customers keep working, including new logins, when the license server is unreachable, for a bounded, centrally controlled time (D11).
- Revoke a displaced session within seconds, and notify its client in real time.
- Even without the real-time path, a revoked session stops working after a short, known time.
- Onboarding a new customer server is a matter of configuration, not code.

**Non-Goals:**
- Federation with outside identity providers (Google, Azure AD, …). The design must not rule it out, but it is not in scope now.
- An admin UI for customers and licenses. Seeding/CLI only in this change.
- Billing or license purchase flows.
- Multi-factor authentication. The design leaves room for it at the login step.

## Decisions

### D1: Three independent npm packages, written in JavaScript
The repository holds three npm packages under `packages/`, managed as npm workspaces for local development:

| Folder | npm package | Runs in |
|---|---|---|
| `packages/license-server` | `@<scope>/license-server` | Node.js |
| `packages/server-integration` | `@<scope>/auth-server` | Node.js (customer web servers) |
| `packages/client` | `@<scope>/auth-client` | Browser and Node.js |

Each package must work on its own:
- It has its own `package.json`, version, changelog, README, tests and `npm publish`.
- It never imports from a sibling package by relative path, and it doesn't depend on a sibling package. A customer installs only `@<scope>/auth-server`, and an app installs only `@<scope>/auth-client`.
- `npm install && npm test` works inside the package folder alone, so a single package can be checked out (for example with git sparse checkout) or later split into its own repository without code changes.
- There is no `shared` package. The few protocol constants (claim names, event names, close codes 4001/4401, error code `session_revoked`) are written down in `docs/protocol.md` and defined in each package. A **contract test** in CI runs all three packages together and checks that they agree, which catches drift.
- *Alternative:* a published `@<scope>/auth-protocol` package that the others depend on. Rejected because it adds a fourth package to version and release for a handful of constants. Reconsider if the protocol grows.
- *Alternative:* three separate git repositories from the start. Not chosen because the end-to-end tests need all three parts together, but the rules above keep that split cheap.

**Language:** modern JavaScript (ES modules, Node ≥ 20), with no build step on the server side. Types are written as JSDoc and checked with `tsc --checkJs --noEmit` in CI. Each package ships generated `.d.ts` files so editors can autocomplete. `@<scope>/auth-client` only uses browser-compatible APIs (`fetch`, `WebSocket`, `crypto.subtle`) so the same code runs in the browser and in Node.

### D2: Roles in OAuth/OIDC terms
- **License server** = Authorization Server + OpenID Provider. It issues all central tokens.
- **Customer web server** has three roles:
  - **Confidential client** of the license server, authenticated with its client credentials and its server UUID. It obtains tokens for its users through the password relay grant (D13) and relays refreshes and logouts.
  - **Login front** for its users: it serves the login form and an Authorization Code + PKCE endpoint pair (`/auth/authorize`, `/auth/token`) to the client library, in online and offline mode alike.
  - **Resource Server**: it accepts `Authorization: Bearer <access-token>` and validates the JWT signature, `iss`, `aud` (its own customer server identifier), `exp` and the session state.
- **Client library** = public OAuth client of its customer server (Authorization Code + PKCE). It receives the ID token, the access token (JWT) and the refresh token, all issued by the license server and handed through by the customer server. It never talks to the license server directly.
- Each customer gets one registered client (`client_id`) and one resource identifier (audience). Tokens for customer A cannot be replayed against customer B.
- *Why:* the stakeholder wants credentials of users who have logged in to be stored on the customer server so they can log in during an outage (D13). That needs the customer server to see the password at login, so it has to own the login form. The client still receives a JWT, as required.
- *Alternative:* the client library logs in at the license server directly (Authorization Code + PKCE against the license server's own login page), and the customer server fetches the user's hash afterwards. That keeps plaintext passwords away from customer servers and was the first version of this design; it was replaced at the stakeholder's request. See D13 and Risks.

### D3: Use a certified OIDC provider library, don't hand-roll the protocol
Build the license server on a certified OpenID Provider library: `oidc-provider` (JavaScript, OpenID-certified). Customer, license and single-session logic attach to its hooks (login interaction, token issuance, session store adapter).
- *Alternative:* Keycloak or another off-the-shelf IdP. It is viable, but the license checks and custom session enforcement would end up as plugins or extensions. Revisit if the custom logic stays small.
- *Alternative:* a hand-written OAuth server. Rejected because the risk of security bugs is too high.

### D4: Token lifetimes and claims
- Access token: JWT, signed with ES256 (RS256 allowed), lifetime **5 minutes**. Claims: `sub`, `sid`, `aud`, `customer_id`, `license_id`, `scope`, `auth_time`, `srv` (the UUID of the customer server the user logged in through, D13), and `ofk`: the thumbprint of the client's offline key, used for offline continuation (D11).
- Refresh token: opaque, rotated on every use, bound to `sid`. Reusing a rotated token revokes the session.
- ID token: standard OIDC claims plus `sid`.
- Signing keys: published at `/.well-known/jwks.json`. Rotate them with an overlap period.
- *Why:* the short access-token lifetime is the upper bound on how long a revoked session can keep working if every push path fails.

### D5: Single-session policy: "last login wins"
Sessions are keyed by **account (`sub`)**. When a login for `sub` succeeds, the license server does the following in one atomic step (a DB transaction with a per-`sub` row lock):
1. Look up the active session(s) for `sub`.
2. Mark them `revoked` (reason `superseded`) and revoke their refresh tokens.
3. Create the new session and issue tokens.
4. After commit, publish a `session.revoked` event for each old `sid`.

The number of allowed sessions is a per-license setting, `max_sessions`, with a default of `1`. Only `1` is required now, but the column costs nothing and covers future "N seats" licenses.
- *Alternative:* "first login wins" (block the new login). Rejected because the stakeholder explicitly wants the earlier user to be logged out.

### D6: Revocation reaches customer servers via back-channel push plus short TTL
Customer servers validate JWTs offline, so they need to learn about revoked `sid`s:
- The license server POSTs a signed **logout token** (modelled on OIDC Back-Channel Logout 1.0) to each customer server's registered `backchannel_logout_uri`. The token carries `sid`, `sub` and the event.
- `server-integration` verifies the logout token and adds the `sid` to an in-memory or Redis **denylist**, with a TTL equal to the access-token lifetime. Requests carrying a denylisted `sid` get `401` with `error="session_revoked"`.
- If delivery fails, the license server retries with backoff. In the worst case, the 5-minute access-token TTL (D4) closes the gap.
- *Alternative:* token introspection on every request. Rejected because it adds latency and makes the license server a per-request dependency. It can be offered as an opt-in mode.

### D7: Real-time client signal via WebSocket on the customer server
- `@<scope>/auth-server` exposes `wss://<customer-server>/auth/events`. The client library connects after login and authenticates with its current access token (central or offline, D11) in the first message, not in the URL, so the token doesn't end up in logs.
- The customer server subscribes the connection to its `sid`. Revocation events reach it from two sources:
  - the license server's back-channel logout (D6), while the central server is online;
  - its own offline session manager (D11), while it is offline.

  In both cases it sends `{"type":"session.revoked","sid":"…","reason":"superseded"}` and closes the connection with an application close code (4001).
- The client library then clears its tokens, cancels in-flight requests and emits a `forcedLogout` event on its event bus (D10).
- The same channel carries `{"type":"mode","mode":"online"|"offline"}` so the UI can show the fallback state (D11).
- Heartbeat with ping/pong every 30 s. Reconnect with exponential backoff. On reconnect, the server immediately sends `session.revoked` if the `sid` is already dead.
- One customer server instance needs no extra infrastructure. Several instances share revocations and WebSocket fan-out through Redis pub/sub (an optional adapter).
- *Fallbacks* if the socket is down: the next API call returns `401 session_revoked` (D6), or the refresh fails with `invalid_grant`. The client library treats both exactly like the WebSocket signal.
- *Why on the customer server, not the license server:* the logout signal must keep working while the central server is unreachable (D11). The customer server already receives every revocation through the back-channel, so it only has to relay it. The client then holds one WebSocket to its own server in both modes.
- *Alternative:* the WebSocket on the license server (the first version of this design). Rejected because it goes silent exactly when the fallback is active.
- SSE was considered too. WebSocket was chosen because the stakeholder suggested it and it allows future client→server messages.

### D8: Persistence
- **MariaDB** (11.4 LTS or later, InnoDB): accounts (hashed passwords, argon2id), customers, licenses, OAuth clients, sessions, refresh tokens. Accessed with the `mariadb` npm driver.
- **Redis**: pub/sub for session events, rate limiting, and optionally the denylist on customer servers.
- *Why:* the session transaction in D5 needs relational guarantees (InnoDB transactions and `SELECT … FOR UPDATE` row locks give the per-`sub` lock), and the event fan-out needs pub/sub.
- `oidc-provider` has no official MariaDB adapter, so the license server implements its small adapter interface (`upsert`, `find`, `findByUid`, `findByUserCode`, `consume`, `destroy`, `revokeByGrantId`) over one table per model with a JSON payload column and an `expires_at` index. Expired rows are removed by a periodic cleanup job, since MariaDB has no TTL.
- *Alternative:* PostgreSQL (the first version of this design). Replaced by MariaDB at the stakeholder's request; nothing in D5 or the outbox depends on PostgreSQL-only features.

### D9: License checks at login and refresh
Login and every refresh check that the account belongs to the customer that owns the requesting `client_id`, that the license is active and not expired, and that it is not suspended. A license that becomes invalid revokes all of its sessions and uses the same event path (`reason: "license_invalid"`).

### D10: Event bus in the client library
The client library exposes one event bus, `client.events`, so the UI can react to session changes without knowing whether a signal came from the WebSocket, an HTTP response or a token refresh.

```js
import { createAuthClient } from '@<scope>/auth-client';

const client = createAuthClient({ serverUrl, clientId }); // serverUrl: the customer server

const off = client.events.on('forcedLogout', ({ reason }) => {
  showDialog(reason === 'superseded'
    ? 'You were logged out because your account signed in somewhere else.'
    : 'Your session has ended.');
});
client.events.once('authenticated', ({ user }) => renderApp(user));
// later: off();
```

API: `on(event, listener)` returns an unsubscribe function, plus `once(event, listener)`, `off(event, listener)` and `on('*', listener)` for all events. This is a small, dependency-free implementation, not Node's `EventEmitter`, so it works the same in browsers.

Events (names and payloads are part of the public API and follow semver):

| Event | Payload | When |
|---|---|---|
| `authenticated` | `{ user }` (ID token claims) | Login finished, or a session was restored at startup |
| `tokenRefreshed` | `{ expiresAt }` | Access token was renewed |
| `forcedLogout` | `{ reason, sid }`, where `reason` is `superseded`, `license_invalid` or `revoked` | Session ended by the server, from any of the three paths |
| `loggedOut` | `{}` | The user called `logout()` |
| `connection` | `{ state }`, where `state` is `connecting`, `open` or `closed` | WebSocket status changes, for example for an "offline" badge |
| `modeChanged` | `{ mode }`, where `mode` is `online` or `offline` | The customer server switched between central and fallback mode (D11) |
| `reauthRequired` | `{ reason }` | An offline session must log in again at the central server after it recovers (D11) |
| `error` | `{ error }` | Errors that don't belong to a specific request call |

Rules:
- A listener that throws doesn't stop other listeners and doesn't break the library. The error is reported as an `error` event, and an error thrown inside an `error` listener is only logged, to avoid loops.
- Listeners run after the library has updated its state, so a `forcedLogout` listener already sees `client.isAuthenticated === false`.
- `forcedLogout` fires exactly once per session, even when the WebSocket message and a `401` arrive together.
- *Alternative:* callback options (`onForcedLogout`) in the constructor. Rejected because several parts of a UI need to listen independently and attach/detach listeners over time.
- *Alternative:* `EventTarget`/`CustomEvent`. Rejected because the payloads end up wrapped in `event.detail`, the API is wordier, and older Node versions behave differently.

### D11: Offline fallback on the customer server
**Goal:** when the license server is unreachable, users of a customer can keep working and can also log in, for a bounded time. Licenses and the single-session rule still apply. The fallback lives entirely in `@<scope>/auth-server`. The client library only follows the customer server's lead.

**Who decides that the central server is down: the customer server, never the client.** `auth-server` health-checks the license server (discovery and token endpoint, every 15 s) with a circuit breaker:
- After 3 consecutive failures or timeouts, it switches to `offline` mode.
- After 2 consecutive successes, it switches back to `online` mode.

The mode is visible at `GET /auth/status` and is pushed over the WebSocket (D7). The client cannot request offline mode itself. Otherwise a user could block the license server in their own network to dodge license checks or the single-session rule.

**1. Signed license lease.** While online, `auth-server` fetches a **license lease** from the license server every hour. The lease is a JWT signed by the license server and contains `customer_id`, `license_id`, the server UUID (`srv`), `status`, `max_sessions`, `accounts_version` and `exp`, where `exp` is now plus the grace period (default **72 h**, set per license centrally). The lease is stored on disk.
- Offline mode works only while a valid, unexpired lease with `status: active` exists. Without one, logins and continuation fail with `503 license_unavailable`.
- A suspended license stops getting new leases, so it stops working offline once the current lease ends. The grace period is the most a customer can run without a check.

**2. Continuing existing sessions.** This covers users who are already logged in when the outage starts.
- At login, the client library creates a non-extractable key pair with WebCrypto (ES256). It sends the public key's thumbprint with its token request to the customer server, which passes it on in the password relay grant (D13), and the license server writes it into the access token as `ofk`.
- When a refresh at the customer server's `/auth/token` fails with `503` and `error="central_unavailable"` (the customer server is offline and can't relay it), the client library calls `POST <customer-server>/auth/offline/token`. The request carries the last central access token (it may be expired) and a proof JWT signed with the private key (`htm`, `htu`, `iat`, `jti`, modelled on DPoP).
- `auth-server` accepts the request only if all of these hold:
  - it is in offline mode;
  - the lease is valid;
  - the central token's signature is valid against the cached JWKS;
  - `aud` matches;
  - the proof matches `ofk`;
  - the `sid` is not revoked;
  - `auth_time` is within `offlineSessionMaxAge` (default **12 h**).
- If so, it issues an **offline access token** signed with the customer server's own key: `iss` = customer server, `amr: ["offline"]`, same `sub`/`sid`, lifetime 15 min. The client renews it the same way while offline.
- Because of the key proof, a stolen expired token alone is worthless.

**3. New logins while offline** (opt-in per customer, `offlineLogin: true`):
- Only users who have logged in **online at this customer server** at least once can log in offline. Their credentials are stored at that online login (D13): `auth-server` hashes the password it relayed with argon2id and keeps the hash, `sub`, claims and the account's `credentials_version` in its local credential store, encrypted at rest with a key from the customer server's configuration. No password hash ever leaves the license server.
- While online, `auth-server` keeps the stored users current with `GET /sync/accounts?since=<version>`, authenticated with client credentials and the server UUID. The license server returns only the accounts linked to that server UUID, with the disabled flag, claims and `credentials_version`, never hashes. A disabled account or a changed `credentials_version` (password changed or reset centrally) deletes the local hash; that user has to log in online here once more before offline login works for them again.
- In offline mode, the login form at `/auth/authorize` (D13) checks the password against the local store instead of relaying it, and `/auth/token` issues offline tokens. The client library's `login()` is the same call in both modes.
- If `offlineLogin` is off, the customer server stores no credentials, only continuation (2) works offline, and new logins get a clear "central login unavailable" error.

**4. Single session while offline.** `auth-server` runs its own single-session manager while offline. It keeps a per-`sub` **cutoff** (`sub` → time of the latest login plus the surviving `sid`):
- An offline login revokes every other session of that `sub`, central or offline. It does so by setting the cutoff, putting the old `sid`s on the denylist and sending `session.revoked` (`superseded`) over the WebSocket.
- This holds because an account belongs to one customer, so every login during an outage goes through this customer server. See open question 3.
- With several instances, the cutoff table and events live in Redis. A single instance keeps them in memory with a disk snapshot.

**5. Getting back online.**
- When the circuit breaker closes, `auth-server` uploads its offline journal (logins, logouts, revocations, with timestamps, tagged with its server UUID) to `POST /sync/offline-events`. The license server stores it for audit and applies "last login wins" across both worlds: if an offline login is newer than a central session of the same `sub`, the central session is revoked, and the other way round.
- Offline tokens are not converted. After recovery, `/auth/offline/token` refuses to renew them and returns `reauth_required`. Each offline session then gets one `reauthRequired` event, after a configurable grace time (default 10 min) so nobody is thrown out mid-task. The client library then runs `login()` again; the user enters their password on the same form, which the customer server now relays to the license server.
- Sessions that were only continued offline keep their central refresh token. The client library simply resumes refreshing through the customer server, which relays to the license server again, and no new login is needed.

**Every timer is configuration.** All durations and thresholds in D4 and D11 are configuration options with the values above as defaults, never constants in code: access-token TTL; offline access-token lifetime; lease grace period (per license, stored centrally) and lease fetch interval; health-check interval, failures-to-offline and successes-to-online; `offlineSessionMaxAge`; re-auth grace time. The local sandbox (change `test-environment`) runs them with shortened values.

**What does *not* work offline:** password changes, account creation, license changes, logins of users who have never logged in online at this customer server, and logins of users whose password was changed centrally after their last online login here.

*Alternatives considered:*
- **Only accept expired central tokens for a grace period.** Simpler, but nobody can log in during an outage (for example at the start of the day), so it does not meet "customers can work".
- **Let the client decide on offline mode.** Rejected because a user could force offline mode to get around license checks or the single-session rule.
- **A full replica of the license server at every customer.** Rejected because of the operational and security cost. Leases and stored verifiers cover the need.
- **Sync every account of the customer to the customer server** (the first version of this design). Replaced by storing only users who have logged in at that server: less sensitive data on each server, and no password hashes leave the license server.
- **No password hashes on customer servers (continuation only).** Safer, and still available as `offlineLogin: false`. It is the right setting for customers who don't need new logins during an outage.

### D12: Several browser tabs share one session
A user may have the app open in several tabs of the same browser. All tabs of one origin and browser profile **share one session**: one login, one `sid`, one refresh token. Otherwise the single-session rule (D5) would make tabs log each other out, and parallel refreshes would trip refresh-token reuse detection (D4), which revokes the session.

**Coordination: leader tab via Web Locks + BroadcastChannel.**
- Every tab of `@<scope>/auth-client` asks for the lock `auth-client:<clientId>:leader` (`navigator.locks.request`). The tab that holds it is the **leader**. When the leader tab closes or crashes, the browser releases the lock and the next tab takes over automatically.
- Only the **leader** does the following:
  - refreshes tokens (central refresh, and offline renewal in D11);
  - holds the WebSocket to the customer server (D7), so there is one connection per browser instead of one per tab;
  - watches the mode (`/auth/status`).
- All tabs talk on the `BroadcastChannel` `auth-client:<clientId>`. Messages:
  - `token` (new access token and its expiry);
  - `refreshRequest` / `refreshResult`;
  - `authenticated`, `forcedLogout`, `loggedOut`, `modeChanged`, `reauthRequired`;
  - `hello` / `state` (sent when a new tab starts).
- **Followers** keep the current access token in memory and send API requests themselves. On a `401 invalid_token` they send `refreshRequest` to the leader and wait for `refreshResult`. Several waiting tabs are served by one refresh.
- Everything that ends the session is broadcast. Whether it is a forced logout, `logout()` or `reauthRequired`, every tab clears its tokens and emits the same event on its own event bus (D10) exactly once. A login in one tab emits `authenticated` in every tab.
- **A new tab** asks for the current state with `hello`. If a session exists, it starts already authenticated, with no redirect.
- **Login race:** if two tabs call `login()` at the same time, the `auth-client:<clientId>:login` lock lets only one run the redirect. The other waits for the `authenticated` broadcast. "At the same time" means the other tab's redirect started less than 15 s ago. An older pending login is treated as abandoned (for example a failed login form left open), so it doesn't block a new one. A waiting tab gives up after 2 min.

**Shared storage.** The refresh token and the non-extractable offline key (D11) are stored in **IndexedDB**, so every tab and a new leader can reach them. `CryptoKey` objects are stored as they are and stay non-extractable. Access tokens are never written to storage; they only live in memory and travel over the BroadcastChannel. Apps can still provide their own storage adapter.

**Node.js and other non-browser environments** have no tabs. There the client uses a single-process coordinator: always leader, no channel. The coordinator is an internal interface, so a later version could also use a `SharedWorker`.

*Alternatives considered:*
- **SharedWorker holding all tokens and the WebSocket.** It's cleaner, but Chrome for Android doesn't support `SharedWorker`, so it can't be the default.
- **One independent session per tab.** Rejected because it conflicts with the single-session rule.
- **`localStorage` + `storage` events.** No reliable locking, so refresh races remain. Rejected.
- **Every tab refreshes on its own but with a lock.** That serializes the refreshes but still needs a channel to share the result, and keeps a WebSocket per tab. The leader model is simpler.

### D13: Customer server identity and login form
**Server UUID.**
- Every customer server has a UUID in its `.env` (`SERVER_ID`). `@<scope>/auth-server` refuses to start without a valid UUID. It is an identifier, not a secret: the customer server still authenticates with its client credentials, and the UUID says *which* server of that customer is calling.
- Several instances of one customer server (behind a load balancer, D7) share one UUID and one credential store. A customer with two separate deployments gives each its own UUID.
- `auth-server` sends the UUID with **every** call to the license server, as the `X-Server-Id` header: the password relay grant, refresh, logout, lease, account sync and journal upload. The license server rejects calls without it with `400 invalid_request`.
- The license server registers a UUID on first use, scoped to the customer that owns the client credentials, and records first and last contact. An operator can block a UUID (seeding CLI), which rejects its calls with `403`. A UUID already registered for another customer is rejected with `403`.
- The license server keeps a **server–account link** (server UUID, `sub`, first and last login). It is written on every successful relay login and is what the account sync (D11.3) and the journal (D11.5) are scoped to. The UUID is also written into access tokens as `srv` and into leases, so a lease copied to another server is refused.

**Login form on the customer server.**
- The client library's `login()` always goes to the customer server: `GET /auth/authorize` with PKCE (`S256`), `state` and the registered `redirect_uri`. `auth-server` shows a minimal login form there (themable through configuration) and is the same URL online and offline.
- **Online:** `auth-server` sends the username and password to the license server's token endpoint with the **password relay grant** (`grant_type=urn:<scope>:grant-type:password-relay`), authenticated with client credentials, plus `X-Server-Id`, the `ofk` thumbprint and the end user's IP for rate limiting. The license server runs the same checks as before (credentials, account belongs to the customer, license, rate limits) and the single-session transaction (D5), then returns access, refresh and ID tokens. `oidc-provider` supports custom grant types, so this stays inside the certified library (D3).
- After a successful relay login with `offlineLogin` on, `auth-server` stores the user in its credential store: argon2id hash of the password, `sub`, claims, `credentials_version`. The first login creates the record; later online logins refresh it.
- `auth-server` then redirects back with a one-time authorization code. The client library exchanges it at `POST /auth/token` with the `code_verifier` and receives the tokens.
- **Refresh and logout** also go through the customer server: `POST /auth/token` with `grant_type=refresh_token` and `POST /auth/logout`. `auth-server` relays them with its client credentials. A stolen refresh token is useless without the customer server's credentials.
- **Offline:** the same form checks the password against the local credential store (D11.3), the code exchange returns offline tokens, and a refresh answers `503 central_unavailable` so the client switches to continuation (D11.2).
- **Credential store:** a local database in `auth-server`'s state directory (SQLite by default), behind a small store adapter so a customer can use their own database. The store is wiped when `offlineLogin` is switched off.
- **Password hashing and encryption:**
  - **Salt:** each password gets a fresh random 16-byte salt, followed by a fixed part of the server UUID: its first 8 bytes (the first three groups, `xxxxxxxx-xxxx-xxxx`). Only the random part is stored. The UUID part is taken from the configuration when the password is checked, so a hash only verifies on the server it was made on. The random part keeps identical passwords from giving identical hashes. A salt made only from the UUID would be the same for every user of the server and is public (it is in every `X-Server-Id` header and in the `srv` claim), so the UUID is never the whole salt.
  - **Hash:** argon2id over the password and that 24-byte salt, with the parameters stored next to the hash so they can be raised later.
  - **Encryption:** the hash is encrypted in the database with AES-256-GCM. The key is derived from the configured store key with HKDF-SHA256, each record gets a fresh 12-byte nonce, and the server UUID and `sub` are the additional authenticated data. A record copied to another user or another server fails to decrypt. Passwords are never stored reversibly, only the encrypted hash.
  - **Changing `SERVER_ID`:** the store records the UUID it was created with. When the configured UUID differs at start, `auth-server` wipes the credential store and logs a warning. Users then need one online login each before offline login works again.
- The license server's own browser login page is not used by customer clients. Their registered grant types are the password relay grant and `refresh_token` only.

*Alternatives considered:*
- **Login at the license server, hash fetched afterwards** (see D2). Keeps plaintext passwords off customer servers and allows SSO, MFA and federation at one central place. Not chosen, at the stakeholder's request.
- **The UUID as the OAuth `client_id`.** Rejected because one customer may run several servers with one audience and one set of credentials; the UUID identifies the server, the `client_id` the customer.
- **Pre-register UUIDs before first use.** Safer against typos, but onboarding would need a central step per server. Kept as an option (Open Questions).

## Risks / Trade-offs

- [Plain JavaScript has no compile-time types, so protocol mistakes slip through] → JSDoc types checked with `tsc --checkJs` in CI, shipped `.d.ts` files, and the cross-package contract test (D1).
- [Protocol constants duplicated across packages drift apart] → Contract test in CI. The constants live in one documented file per package.

- [The license server is a single point of failure for logins] → The offline fallback (D11) covers outages of up to the lease grace period. The license server still runs stateless behind a load balancer, with HA MariaDB (for example Galera or primary/replica) and Redis.
- [Password hashes on customer servers widen the attack surface] → Offline login is opt-in per customer. Only users who logged in at that server are stored. Hashes are argon2id with a random salt per password plus a server-UUID part, computed on the customer server, encrypted with AES-256-GCM, and removed when `offlineLogin` is turned off or the password changes centrally.
- [Customer servers see plaintext passwords at every login (D13)] → A compromised customer server can collect the passwords of everyone who logs in there. Mitigations: TLS required outside `*.localhost`, passwords are never logged or persisted in plaintext (tested), relay calls are rate-limited per server UUID, and the license server alerts on unusual relay volume. This is the main cost of the stakeholder's choice; the D2 alternative avoids it.
- [The password relay grant is not a standard OAuth grant] → It is close to the deprecated password grant, so standard OAuth clients can't use it and security reviews will ask about it. It is limited to confidential customer clients with a server UUID, documented in `docs/protocol.md`, and covered by the contract test.
- [Central login features (SSO across customer servers, MFA, outside identity providers) can't use the license server's own login page] → MFA, if added later, has to be relayed as a second step through the customer server's form. Federation stays possible only through the D2 alternative.
- [A typo in `SERVER_ID` registers a new server and loses the account links] → The license server lists new UUIDs per customer and alerts on them; offline login simply needs one more online login per user.
- [A customer cuts its server off from the license server on purpose to avoid license checks] → Leases expire after the grace period, offline usage is reported in the journal on reconnect, and the license server alerts on long or repeated offline periods.
- [A "split brain" during a network partition: users log in both centrally (from outside) and offline] → Accounts are per customer, so logins go through the customer server. The journal reconciliation on reconnect revokes the older session. Document this as a known edge case.
- [Clock tampering on the customer server extends the lease] → The server rejects leases whose `iat` is in the future, and the license server compares server time on every sync. The grace period stays the upper bound.
- [Revocation lag when both the push and the WebSocket fail] → Bounded by the 5-minute access-token TTL. Document this and make the TTL configurable.
- [Race: two logins for the same `sub` at the same time] → Per-`sub` row lock in the login transaction (D5). Exactly one session survives.
- [Credential sharing turns into "ping-pong" logouts] → This is intended behaviour, but log it and rate-limit logins per account. Expose a metric so that abuse is visible.
- [Tokens stored in browser storage are exposed to XSS] → Access tokens stay in memory only. The refresh token must sit in IndexedDB so tabs can share it (D12), so it is bound to the session and rotated, and reuse revokes the session. The offline key is non-extractable. Docs recommend a strict CSP, and the BFF mode (D2 alternative) for high-risk browser apps.
- [The leader tab is frozen or throttled by the browser (background tab), so refreshes come late] → Followers that need a token send `refreshRequest`. If there is no answer within 5 s, the follower requests the leader lock with `steal: true` and takes over. Leadership is re-checked when a tab becomes visible.
- [Two browsers or browser profiles of the same user] → They are different sessions on purpose, and the newer login displaces the older one (D5). Document this for support.
- [Older browsers without Web Locks or BroadcastChannel] → The client library detects this and falls back to single-tab mode, where each tab has its own session, and emits a warning. All current browsers support both APIs.
- [Customer server clock skew breaks `exp` validation] → Allow 30 s of leeway in `server-integration`.
- [Back-channel endpoint on a customer server is unreachable] → Retry queue with backoff and alerting. The TTL bounds the impact.

## Migration Plan

New system, so there is no data to migrate. Rollout:
1. Deploy the license server with seeded customers and licenses.
2. Register each customer (client_id, audience, back-channel URI), give each customer server a `SERVER_ID` UUID in its `.env`, and roll out `@<scope>/auth-server` there. Before relying on the fallback, confirm the first lease fetch. Offline login works per user only after that user's first online login at the server.
3. Ship the client library to applications.

Rollback: customer servers keep their previous authentication path behind a feature flag until cut-over is confirmed, if one exists.

## Decisions taken before coding (tasks 0.1, 0.2)

Answered on 2026-12-06:
- **Q1 – scope, registry, framework:** keep the placeholder scope `@scope/…` (renaming is a find-and-replace before the first publish; the registry is chosen then). Customer servers use **plain Node `http`**: `@scope/auth-server` ships the framework-neutral core only, and the sandbox customer server is the reference example. No Express/Fastify adapter in this change.
- **Q2 – client environments:** browser SPAs and Node.js.
- **Q3 – account scope:** an account belongs to **exactly one customer**. Offline single-session enforcement (D11.4) relies on this.
- **Q4 – displacement:** a new login **always** displaces the older session, with no confirmation prompt.
- **Q9 – credential store driver:** `node:sqlite`. `engines` is raised to **Node ≥ 22.5** in all packages (the sandbox image already runs Node 22). Argon2id uses `hash-wasm` (WebAssembly, no native build).

## Open Questions

1. **npm scope and registry**: which scope (`@<scope>/…`), and is it the public npm registry or a private one? Which web framework(s) do customer servers use (Express, Fastify, …), so that `@<scope>/auth-server` ships matching middleware?
2. **Client environments**: browser SPA, desktop, mobile, or several? This affects token storage and the redirect handling in the client library.
3. **Account scope**: is an account global, or does it belong to exactly one customer? Can the same user log in at several customer servers?
4. Should a new login **always** displace the old session, or should the user be asked to confirm ("You are logged in elsewhere, continue?")?
5. Are there licenses with more than one concurrent seat (`max_sessions > 1`) planned soon?
6. Offline fallback limits: is a **72 h** lease grace period and a **12 h** maximum offline session age acceptable? Should new logins while offline (`offlineLogin`, which means password hashes on customer servers) be on or off by default?
7. If accounts can be global (question 3), single-session enforcement can't be guaranteed during an outage. Is the reconciliation on reconnect good enough?
8. Server UUIDs: register on first use (current design) or only after an operator pre-registers them?
9. Credential store driver: `node:sqlite` needs Node ≥ 22.5 (the packages currently allow Node 20); `better-sqlite3` works on Node 20 but is a native module. Which one, or raise `engines` to Node 22?
10. Now that only users who logged in are stored, should `offlineLogin` default to on?
11. Several instances of one customer server share one UUID and one credential store (D13). Can they share one state directory on disk (offline signing key, lease, credential database), or do the offline key, lease and store move to Redis or a shared database in multi-instance setups? Raised by change `customer-server` (its `multi` sandbox profile stays online-only until this is decided).
