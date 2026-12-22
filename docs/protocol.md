# Central auth protocol

This document is the single written source for every name the three packages share. Each package
defines the constants below in its own `src/protocol.js` (design D1: no shared package). The contract
test (`test/contract/protocol.test.mjs`) imports all three files and fails when they disagree with
each other or with the tables here.

Parties:

- **License server** (`@stvischer/license-server`): OAuth 2.0 Authorization Server and OpenID Provider.
- **Customer server** (`@stvischer/auth-server`, mounted in a customer's web server): confidential client of
  the license server, login front and resource server for its users.
- **Client** (`@stvischer/auth-client`): public client of its customer server. It never talks to the
  license server.

## 1. Server identity: `X-Server-Id`

Every customer server has a UUID in its configuration (`SERVER_ID`). It sends the UUID as the
`X-Server-Id` header on **every** request to the license server: token endpoint (relay login and
refresh), logout, lease, account sync and journal upload.

| Situation | License server answer |
|---|---|
| Header missing or not a UUID | `400 {"error":"invalid_request"}` |
| Unknown UUID, valid client credentials | registered for the client's customer, request continues |
| UUID registered for another customer | `403 {"error":"server_forbidden"}` |
| UUID blocked by an operator | `403 {"error":"server_blocked"}` |

Customer servers also send `X-Server-Time: <unix ms>` so the license server can watch clock drift.

## 2. Password relay grant

```
POST {token_endpoint}
Authorization: Basic base64(client_id:client_secret)
X-Server-Id: <uuid>
Content-Type: application/x-www-form-urlencoded

grant_type=urn:scope:grant-type:password-relay
&username=<email>&password=<password>
&ofk=<base64url SHA-256 JWK thumbprint of the client's offline key>   (optional)
&end_user_ip=<IP of the end user>                                    (optional, rate limiting)
&scope=openid
```

`end_user_ip` is the address the customer server determined itself (from the socket, or from `X-Forwarded-For` of its configured trusted proxies only). The license server uses it for its per-IP rate limit when it is a valid IP address, and otherwise the caller's own address.

Only confidential customer clients may use it. Their registered grant types are this grant and
`refresh_token`; they have no response types, so the authorization endpoint refuses them.
The answer is a normal token response (`access_token`, `refresh_token`, `id_token`, `expires_in`,
`token_type`) plus two extension members used by the customer server's credential store:

| Member | Meaning |
|---|---|
| `credentials_version` | Integer, raised by the license server whenever the account's password changes |
| `offline_login` | `true` when the customer has offline login enabled |

Errors: `invalid_client` (client credentials), `invalid_grant` with `error_description` (wrong
credentials, account of another customer, disabled account), `license_invalid` (license expired or
suspended), `rate_limited` (HTTP 429).

Refresh uses the standard `grant_type=refresh_token` with client credentials and `X-Server-Id`.
Refresh tokens rotate on every use; presenting a rotated one revokes the session (`invalid_grant`).

## 3. Token claims

### Central access token (JWT, `typ: at+jwt`, ES256)

| Claim | Meaning |
|---|---|
| `iss` | License server issuer URL |
| `sub` | Account identifier |
| `aud` | The customer's resource identifier (audience) |
| `exp`, `iat`, `jti` | Standard |
| `sid` | Session identifier at the license server |
| `customer_id`, `license_id` | Customer and license of the session |
| `scope` | Granted scope |
| `auth_time` | Time of the password login that created the session |
| `srv` | UUID of the customer server the login came through |
| `ofk` | Thumbprint of the client's offline key (absent when the client sent none) |
| `client_id` | The customer's OAuth client |

### Offline access token (JWT, `typ: at+jwt`, ES256, signed by the customer server)

Same `sub`, `sid`, `aud`, `customer_id`, `license_id`, `srv`, `auth_time`, plus
`iss` = the customer server's public URL and `amr: ["offline"]`. Offline logins add
`offline_login: true`. Default lifetime 15 minutes.

### ID token

Standard OIDC claims (`sub`, `email`, `name`, `auth_time`) plus `sid`.

## 4. Back-channel logout

The license server POSTs `logout_token=<JWT>` (form-encoded) to the customer's
`backchannel_logout_uri`. The JWT follows OIDC Back-Channel Logout 1.0:

| Claim | Value |
|---|---|
| `typ` header | `logout+jwt` |
| `iss` | License server issuer |
| `aud` | The customer's `client_id` |
| `iat`, `exp`, `jti` | Standard (`exp` = `iat` + 120 s) |
| `sub`, `sid` | The revoked session |
| `events` | `{"http://schemas.openid.net/event/backchannel-logout": {}}` |
| `reason` | One of the revocation reasons (section 6) |

The customer server answers `200` and puts `sid` on its denylist, or `400` when the token is invalid.
Failed deliveries are retried with exponential backoff.

## 5. Session events WebSocket (customer server)

Endpoint: `GET /auth/events` with `Upgrade: websocket` on the customer server.

| Direction | Message |
|---|---|
| client → server (first message, within 10 s) | `{"type":"auth","access_token":"<central or offline JWT>"}` |
| server → client | `{"type":"subscribed","sid":"…","mode":"online"\|"offline"}` |
| server → client | `{"type":"session.revoked","sid":"…","reason":"…"}`, then close `4001` |
| server → client | `{"type":"mode","mode":"online"\|"offline"}` |
| server → client | `{"type":"reauth_required","sid":"…"}` (offline-login sessions after recovery) |

Close codes:

| Code | Meaning | Client reconnects? |
|---|---|---|
| `4001` | Session revoked | No |
| `4401` | Authentication missing, invalid or too late | Only with a new token |

The server pings every 30 s and closes a connection that missed two pongs.

## 6. Revocation reasons

`superseded` (a newer login of the same account), `logout` (explicit logout), `license_invalid`
(license expired or suspended), `revoked` (refresh-token reuse or operator action).

## 7. Error codes on the customer server

| HTTP | `error` | Where | Meaning |
|---|---|---|---|
| 401 | `invalid_token` | any protected route | Missing, malformed, expired or foreign token. Sent as `WWW-Authenticate: Bearer error="invalid_token"` |
| 401 | `session_revoked` | any protected route | The token's `sid` is revoked. `WWW-Authenticate: Bearer error="session_revoked"` |
| 503 | `central_unavailable` | `/auth/token` refresh | Customer server is offline; use offline continuation |
| 409 | `central_available` | `/auth/offline/token` | Customer server is online; refresh normally |
| 503 | `license_unavailable` | offline endpoints and offline login | No valid, active license lease |
| 401 | `reauth_required` | `/auth/offline/token` | Session too old, or recovered after an outage |
| 503 | `central_login_unavailable` | offline login | Offline login disabled, or user never logged in online here |
| 400 | `invalid_grant` | `/auth/token` | Code reused, expired, wrong verifier; refresh rejected by the license server |

## 8. Customer server endpoints (for the client)

| Endpoint | Purpose |
|---|---|
| `GET /auth/authorize` | Login form. `response_type=code`, `client_id`, `redirect_uri`, `state`, `code_challenge`, `code_challenge_method=S256`, `ofk` |
| `POST /auth/authorize` | Form submission (internal to the login form) |
| `POST /auth/token` | `grant_type=authorization_code` (`code`, `code_verifier`, `redirect_uri`) or `grant_type=refresh_token` |
| `POST /auth/offline/token` | Offline continuation: `{"access_token":"…","proof":"<JWT>"}` |
| `POST /auth/logout` | `{"refresh_token":"…"}` with the bearer access token |
| `GET /auth/status` | `{"mode","issuer","serverId","offlineLogin","centralOfflineLogin":{"value","source","at"},"lease":{…},"lastSync",…}`. `offlineLogin` is the effective state: the server's `offlineLogin` option is on and the central switch is not off. `centralOfflineLogin.value` is `true`, `false` or `null` (unknown), `source` is `lease`, `login`, `sync` or `null` |
| `POST /auth/backchannel-logout` | Back-channel logout from the license server |
| `GET /auth/events` | Session events WebSocket |

### Offline proof JWT

Signed with the client's non-extractable ES256 offline key; the public key travels in the header.

| Part | Value |
|---|---|
| header `typ` | `offline-proof+jwt` |
| header `jwk` | Public key; its RFC 7638 SHA-256 thumbprint must equal the token's `ofk` |
| `htm` | `POST` |
| `htu` | Absolute URL of `/auth/offline/token` on the customer server |
| `iat` | Within 60 s of the server's clock |
| `jti` | Unique; replays are refused |

## 9. License server sync endpoints (for customer servers)

All need client credentials (HTTP Basic) and `X-Server-Id`.

| Endpoint | Answer |
|---|---|
| `GET /sync/lease` | `{"lease":"<JWT typ license-lease+jwt>"}` with `customer_id`, `license_id`, `srv`, `status`, `max_sessions`, `accounts_version`, `offline_login` (boolean, `true` when the customer has offline login enabled), `iat`, `exp` = `iat` + grace period, `aud` = client_id |
| `GET /sync/accounts?since=<n>` | `{"version":n,"accounts":[{"sub","email","name","disabled","credentials_version"}]}`, only accounts linked to the calling server, `403` with `offline_login_disabled` when offline login is off |
| `POST /sync/offline-events` | Body `{"events":[{"type":"login"\|"logout"\|"revoke","sub","sid","at","reason?"}]}`. Answer `{"accepted":n,"revokeOffline":["sid",…]}`: offline sessions older than a central login of the same account |
| `POST /session/logout` | Body `{"refresh_token":"…"}` or `{"sid":"…"}`; revokes the session with reason `logout` |

## 10. Client event bus (public API)

| Event | Payload |
|---|---|
| `authenticated` | `{ user }` |
| `tokenRefreshed` | `{ expiresAt }` |
| `forcedLogout` | `{ reason, sid }` |
| `loggedOut` | `{}` |
| `connection` | `{ state }`: `connecting`, `open`, `closed` |
| `modeChanged` | `{ mode }`: `online`, `offline` |
| `reauthRequired` | `{ reason }` |
| `error` | `{ error }` |

## 11. Tab coordination (browser)

Web Lock names: `auth-client:<clientId>:leader`, `auth-client:<clientId>:login`.
BroadcastChannel name: `auth-client:<clientId>`. Message types: `token`, `refreshRequest`,
`refreshResult`, `hello`, `state`, `authenticated`, `forcedLogout`, `loggedOut`, `modeChanged`,
`reauthRequired`.
