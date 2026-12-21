# client-library Specification

## Purpose

The `@stvischer/auth-client` library for browser SPAs and Node: PKCE login at the customer server, token refresh, offline continuation, forced-logout and mode events, and one shared session across the tabs of a browser.

## Requirements

### Requirement: Login via Authorization Code + PKCE at the customer server
The client library SHALL perform the Authorization Code flow with PKCE against its customer server's `/auth/authorize` and `/auth/token`, in online and offline mode alike, and SHALL NOT contact the license server directly. It SHALL store the resulting tokens. For every login it SHALL generate a non-extractable ES256 offline key pair and send its thumbprint with the token request.

#### Scenario: Successful login
- **WHEN** the application calls `login()` and the user authenticates successfully on the customer server's login form
- **THEN** the library holds a valid access token, refresh token and ID token, and emits `authenticated` with the user's claims

#### Scenario: Login rejected
- **WHEN** the customer server returns an error (for example an invalid license)
- **THEN** `login()` rejects with a typed error carrying the OAuth error code

#### Scenario: Login while the customer server is offline
- **WHEN** `/auth/status` reports `offline` and the application calls `login()`
- **THEN** the library runs the same flow against the same customer server endpoints, without changes to the application code

### Requirement: Offline continuation
Token refreshes SHALL go to the customer server's `/auth/token`. When a refresh fails with `central_unavailable`, the client library SHALL request an offline access token from the customer server, presenting the last central access token and a proof signed with its offline key. It SHALL keep renewing offline tokens there while the customer server reports `offline`, and it SHALL go back to normal refresh when the mode returns to `online`.

#### Scenario: License server goes down while the user is working
- **WHEN** the license server becomes unreachable and the access token expires
- **THEN** the library obtains an offline token from the customer server, API requests continue without user interaction, and `modeChanged` with `mode: 'offline'` is emitted

#### Scenario: Back online
- **WHEN** the customer server reports `online` again, and the session still holds its central refresh token
- **THEN** the library refreshes its central tokens through the customer server and emits `modeChanged` with `mode: 'online'`

#### Scenario: Re-login required after recovery
- **WHEN** the customer server answers an offline renewal with `reauth_required`
- **THEN** the library clears its tokens and emits `reauthRequired`, not `forcedLogout`

### Requirement: Authenticated request handling
The client library SHALL provide a request function that attaches `Authorization: Bearer <access token>` to every request sent to the configured customer server.

#### Scenario: Token attached
- **WHEN** the application sends a request through the library while logged in
- **THEN** the request carries the current access token

#### Scenario: Not logged in
- **WHEN** the application sends a request while no session exists
- **THEN** the library rejects with a `NotAuthenticated` error without sending the request

### Requirement: Transparent token refresh
The client library SHALL refresh the access token before it expires, and on a `401 invalid_token` response SHALL refresh once and retry the request once. Concurrent requests SHALL share a single refresh call.

#### Scenario: Expired token during request
- **WHEN** a request returns `401` with `error="invalid_token"` and the refresh succeeds
- **THEN** the library retries the request once with the new token and returns its result to the caller

#### Scenario: Parallel requests during refresh
- **WHEN** five requests hit an expired token at the same time
- **THEN** exactly one refresh call is made, and all five requests are retried with the new token

### Requirement: Forced logout handling
The client library SHALL treat any of the following as a forced logout: a `session.revoked` WebSocket message, a `401` with `error="session_revoked"`, or `invalid_grant` on refresh. On a forced logout it SHALL clear all tokens, reject pending requests with `SessionRevoked`, and emit a `forcedLogout` event with the reason.

#### Scenario: Displaced by another login
- **WHEN** the WebSocket delivers `session.revoked` with reason `superseded`
- **THEN** the library clears its tokens and emits `forcedLogout` with reason `superseded` exactly once

#### Scenario: Socket was down
- **WHEN** the WebSocket is disconnected and the next API call returns `401 session_revoked`
- **THEN** the library emits `forcedLogout` with the same behaviour as the WebSocket path

### Requirement: Session event connection management
After login the client library SHALL connect to the session events WebSocket on the customer server, authenticate with the current access token, and reconnect with exponential backoff (capped at 30 seconds) after unexpected disconnects. It SHALL NOT reconnect after close code 4001.

#### Scenario: Network blip
- **WHEN** the WebSocket drops unexpectedly
- **THEN** the library reconnects with backoff and re-authenticates with a fresh access token

#### Scenario: Revoked close
- **WHEN** the server closes the socket with code 4001
- **THEN** the library does not reconnect

### Requirement: Explicit logout
The client library SHALL provide `logout()`, which ends the session through the customer server's `/auth/logout` (relayed to the license server while online), closes the WebSocket, clears tokens and emits `loggedOut`.

#### Scenario: User logs out
- **WHEN** the application calls `logout()`
- **THEN** the session is revoked at the license server, and the library emits `loggedOut`, not `forcedLogout`

### Requirement: Event bus for UI signals
The client library SHALL expose an event bus at `client.events` with `on(event, listener)` (returning an unsubscribe function), `once`, `off`, and a `'*'` wildcard. It SHALL emit at least `authenticated`, `tokenRefreshed`, `forcedLogout`, `loggedOut`, `connection`, `modeChanged`, `reauthRequired` and `error`, with the payloads documented in the design.

#### Scenario: UI listens for forced logout
- **WHEN** the UI registers `client.events.on('forcedLogout', handler)` and the session is superseded by another login
- **THEN** `handler` is called once with `{ reason: 'superseded', sid }`, and `client.isAuthenticated` is already `false` when it runs

#### Scenario: Unsubscribe
- **WHEN** the UI calls the function returned by `on()` and a matching event fires afterwards
- **THEN** the listener is not called

#### Scenario: Once
- **WHEN** a listener is registered with `once('tokenRefreshed', …)` and the token is refreshed twice
- **THEN** the listener is called exactly once

#### Scenario: Wildcard listener
- **WHEN** a listener is registered with `on('*', …)`
- **THEN** it receives every event together with its name

#### Scenario: Faulty listener
- **WHEN** one `forcedLogout` listener throws
- **THEN** the other `forcedLogout` listeners still run, the library state stays consistent, and an `error` event is emitted

#### Scenario: Connection status
- **WHEN** the session WebSocket opens, drops and reconnects
- **THEN** `connection` events are emitted with `state` `open`, then `closed`, then `connecting`, then `open`

#### Scenario: Fallback indicator
- **WHEN** the WebSocket delivers `{"type":"mode","mode":"offline"}`
- **THEN** `modeChanged` is emitted with `{ mode: 'offline' }`, so the UI can show a "limited mode" banner

### Requirement: Runs in browser and Node.js
The client library SHALL depend only on standard web APIs (`fetch`, `WebSocket`, `crypto.subtle`) and SHALL work in current browsers and in Node.js ≥ 20 without polyfills.

#### Scenario: Node usage
- **WHEN** the package is imported in Node.js 20 and used against a test customer server
- **THEN** login by injected authorization code, requests and forced-logout events work as in the browser

### Requirement: Shared session across browser tabs
In browsers, all tabs of the same origin and `clientId` SHALL share one session. A login in one tab SHALL authenticate all tabs. A logout, forced logout or re-authentication request in one tab SHALL apply to all tabs. A newly opened tab SHALL start authenticated without a redirect if a session exists.

#### Scenario: Second tab opened
- **WHEN** the user is logged in in tab A and opens the app in tab B
- **THEN** tab B is authenticated with the same `sid` without a new login, and no session is superseded

#### Scenario: Login in one tab
- **WHEN** tabs A and B are open and logged out, and the user logs in in tab A
- **THEN** both tabs emit `authenticated`

#### Scenario: Forced logout reaches all tabs
- **WHEN** the session is superseded by a login on another device while tabs A, B and C are open
- **THEN** each of the three tabs emits `forcedLogout` with reason `superseded` exactly once and clears its tokens

#### Scenario: Logout in one tab
- **WHEN** the user calls `logout()` in tab B
- **THEN** all tabs emit `loggedOut`

#### Scenario: Two tabs start login at once
- **WHEN** tabs A and B both call `login()` at the same time
- **THEN** only one authorization redirect happens, and both tabs end up authenticated with the same session

### Requirement: Single refresher and single connection per browser
Exactly one tab (the leader, chosen with the Web Locks API) SHALL refresh tokens, renew offline tokens, and hold the session WebSocket. Other tabs SHALL get new access tokens from the leader over a BroadcastChannel. When the leader tab closes, another tab SHALL take over without user interaction.

#### Scenario: No parallel refresh
- **WHEN** the access token expires while five tabs are open and each sends an API request
- **THEN** exactly one refresh request reaches the customer server, all five requests succeed with the new token, and refresh-token reuse detection is not triggered

#### Scenario: One WebSocket per browser
- **WHEN** three tabs are open and logged in
- **THEN** the customer server sees exactly one WebSocket connection for that session

#### Scenario: Leader tab closed
- **WHEN** the leader tab is closed while two other tabs remain open
- **THEN** one of them becomes leader, opens the WebSocket, and continues refreshing tokens, and the session stays active

#### Scenario: Leader frozen in background
- **WHEN** a follower's `refreshRequest` gets no answer within 5 seconds
- **THEN** the follower takes over leadership and performs the refresh itself

#### Scenario: Browser without Web Locks or BroadcastChannel
- **WHEN** the library runs in a browser that lacks either API
- **THEN** it falls back to single-tab mode and emits an `error` event with a `MultiTabUnsupported` warning

### Requirement: Pluggable token storage
The client library SHALL keep access tokens in memory only. In browsers it SHALL store the refresh token and the non-extractable offline key in IndexedDB by default so all tabs can use them, and it SHALL accept a storage adapter that replaces this.

#### Scenario: Custom storage
- **WHEN** the application provides a storage adapter
- **THEN** the library reads and writes the refresh token only through that adapter

#### Scenario: Access token never persisted
- **WHEN** the library has been in use with several tabs
- **THEN** no access token is found in `localStorage`, `sessionStorage` or IndexedDB
