## Why

Each customer runs their own web server, but licensing and identity must be controlled centrally. One license must not be shared by several people at once. Today there is no shared authentication layer, so each deployment would have to solve login, token handling and session enforcement by itself. A central OAuth2/OIDC-based license server, with one client library on top of it, gives every customer deployment the same secure login and enforces a single active session per account.

## What Changes

- Introduce a **central license server** that acts as the OAuth 2.0 Authorization Server and OpenID Connect Provider. It authenticates users, checks the customer's license, and issues signed JWTs (ID token and access token).
- Enforce **one active session per account**: when the same credentials log in again, the previous session is revoked.
- Push a **logout signal** to the displaced session in real time over a WebSocket channel served by the customer server.
- Add an **offline fallback** in the customer servers so customers keep working when the central license server is unreachable. Existing sessions continue, and users who have logged in at that customer server before can log in again (opt-in), within a centrally controlled grace period based on a signed license lease. The single-session rule is still enforced locally, and everything is reconciled when the central server returns.
- Provide a **customer web server integration**: each customer's own server is identified by a **UUID in its `.env`** and sends it with every call to the license server. It shows the **login form** to its users and relays the credentials to the license server; on a user's first login there it **stores the user's credentials** (argon2id hash, encrypted) in its own database, so that user can log in while the license server is unreachable. It runs the Authorization Code + PKCE flow towards the client library, validates JWTs locally against the license server's JWKS, and checks for revoked sessions.
- The license server uses the server UUID to **link users to the customer servers** they have logged in through, and scopes account sync, leases and the offline journal to that server.
- Provide a **client library** that handles requests for applications: it runs the login flow, stores and attaches tokens, refreshes them, retries on 401, and listens on the session WebSocket. It has an **event bus** so the UI can subscribe to signals such as forced logout.
- Ship the three parts as **independent npm packages** written in JavaScript: `@<scope>/license-server`, `@<scope>/auth-server` (customer web server side) and `@<scope>/auth-client`. Each package can be checked out, installed, tested and published on its own.

## Capabilities

### New Capabilities
- `oidc-provider`: The central license server's OAuth 2.0 / OIDC endpoints: discovery, authorize, token, JWKS, userinfo, revocation. Covers client registration per customer and JWT issuance.
- `license-validation`: Customer and license model, and checks run at login and token refresh (license active, customer server allowed to use it).
- `single-session-enforcement`: Only one active session per account. A new login revokes the previous session and its refresh token.
- `session-events`: WebSocket channel on the customer server that delivers session events (`session.revoked`, mode changes) to connected clients, online and offline.
- `offline-fallback`: Outage detection, license leases, offline continuation of sessions, opt-in offline login, offline single-session enforcement, and reconciliation after recovery.
- `server-integration`: Middleware/SDK that customer web servers use to act as OIDC relying party, validate JWTs and reject revoked sessions.
- `customer-server-login`: Server UUID, the login form and Authorization Code + PKCE endpoints on the customer server, the password relay grant to the license server, server–account links, and the local credential store filled at a user's first login.
- `client-library`: Client-side request handling: login and logout, attaching tokens, refreshing tokens, handling 401s, and an event bus that tells the UI about forced logout and other session signals.

### Modified Capabilities
<!-- None: there are no existing specs. -->

## Impact

- **New code**: three separately publishable JavaScript npm packages in this repo (license server, server integration, client library).
- **New APIs**: OIDC endpoints and a WebSocket endpoint on the license server.
- **Dependencies**: an OAuth/OIDC library for the provider, a JOSE/JWT library, a WebSocket library, and a persistent store for clients, licenses and sessions (plus pub/sub if the license server scales horizontally).
- **Configuration**: every customer server needs a `SERVER_ID` UUID in its `.env`, sent with every call to the license server.
- **Operations**: thanks to the fallback, customer deployments survive license-server outages of up to the lease grace period. Key rotation, lease and sync monitoring, and alerts on long offline periods still need to be planned.
- **Security**: customer servers see users' plaintext passwords at login, because they own the login form. With offline login enabled, password hashes of users who have logged in there are stored, encrypted, on that customer server. No hashes leave the license server.
