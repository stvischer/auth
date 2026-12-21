# @stvischer/auth-server

Integration for a customer's web server. It does these jobs:

- shows the login form;
- relays logins and refreshes to the license server with the customer's client credentials;
- validates access tokens on API requests;
- receives back-channel logouts and pushes them to browsers over a session events WebSocket;
- keeps users working while the license server is unreachable (offline fallback).

Applications use `@stvischer/auth-client` against this server. The protocol is in [`docs/protocol.md`](../../docs/protocol.md).

Requires Node.js 22.5 or later. It uses the built-in `node:sqlite` for the offline credential store, and optionally Redis when several instances run behind a load balancer. The core works with plain Node `http` and has no framework dependency.

## Usage

```js
import http from 'node:http';
import { createAuthServer } from '@stvischer/auth-server';

const auth = await createAuthServer({
  serverId: process.env.SERVER_ID, // UUID of this customer server, from its .env
  issuer: 'https://license.example.com',
  audience: 'https://app.customer-a.example',
  clientId: 'customer-a',
  clientSecret: process.env.CLIENT_SECRET,
  stateDir: '/var/lib/customer-a/auth',
  offlineLogin: true,
  offlineStoreKey: process.env.OFFLINE_STORE_KEY,
});

const server = http.createServer(async (req, res) => {
  if (await auth.handle(req, res)) return; // /auth/* endpoints
  if (req.url.startsWith('/api/')) {
    const result = await auth.verifyRequest(req);
    if (!result.ok) {
      res.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
      return res.end(JSON.stringify(result.body)); // 401 invalid_token | session_revoked, unchanged
    }
    // result.claims: sub, sid, customer_id, license_id, …
  }
  // …
});
auth.attach(server, { path: '/auth/events' }); // session events WebSocket
server.listen(8080);
process.on('SIGTERM', async () => {
  await auth.close();
  server.close();
});
```

The sandbox customer server ([`sandbox/customer-server/`](../../sandbox/customer-server/)) is the reference example: `app.mjs` (routing), `server.mjs` (startup and shutdown) and `config.mjs` (environment variables to options).

API: `handle(req, res)` returns `true` for the routes it owns. Also `verifyRequest(req)`, `attach(server, { path })`, `status()` (the `/auth/status` body), `mode` (`online` or `offline`) and `close()`.

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET/POST /auth/authorize` | Login form (PKCE S256, `state`, `ofk`). Online it relays to the license server; offline it checks the local credential store |
| `POST /auth/token` | Code exchange, and refresh relayed to the license server. Offline it answers `503 central_unavailable` |
| `POST /auth/offline/token` | Offline continuation with a proof of the client's offline key |
| `POST /auth/logout` | Logout, relayed to the license server when online and journaled otherwise |
| `GET /auth/status` | Mode, lease, last sync and health |
| `POST /auth/backchannel-logout` | Logout tokens from the license server |
| `GET /auth/events` | Session events WebSocket: `auth`, `subscribed`, `session.revoked` (close 4001), `mode`, `reauth_required` |

## Offline fallback

A circuit breaker checks the license server. After `failuresToOffline` failed checks the server switches to **offline** and tells clients (`mode` message). After `successesToOnline` good checks it switches back.

While offline:

- **Continuation:** existing sessions keep working. `/auth/offline/token` issues short-lived tokens, signed by this server, against the last central access token. The client must sign a proof with the non-extractable key bound to the session (`ofk`), so a stolen token alone is useless. A session can continue for at most `offlineSessionMaxAgeSeconds` after its login.
- **Offline login** (`offlineLogin: true`): users who have logged in **online at this server before** can log in with their password. It is checked against the local credential store: argon2id with a per-record salt, encrypted with AES-256-GCM under a key derived from `offlineStoreKey`, and bound to this server's UUID and the user's `sub`. The store holds only users linked to this server. Disabled accounts and password changes reach it through account sync. An offline login supersedes the user's other known sessions on this server.
- **License lease:** nothing works offline without a valid signed lease. When the lease expires (its grace period is set per license), offline tokens and offline logins fail with `503 license_unavailable`.
- **Journal:** offline logins, displacements and logouts are journaled. After recovery they are uploaded to the license server, which applies last-login-wins and may tell the server to revoke offline sessions. Continued sessions go back to central refresh. Sessions from an offline login get `reauth_required` after `reauthGraceSeconds`.

**Security trade-offs.** Offline login means password verifiers live on the customer server. They are encrypted and bound to the server, but a compromise of the server and of its `offlineStoreKey` exposes them to offline guessing. Leave `offlineLogin` off unless the customer needs logins during outages. Switching it off deletes the stored records at the next start. While offline, single-session enforcement covers only this server: the license server can't see offline logins until the journal arrives, and then the newest login wins. The lease grace period bounds how long a server may run without the license server. Keep it as short as operations allow.

### Credential store adapter

The default is SQLite in `stateDir`. To use your own database, pass `credentialStore` with this shape (all async):
`get(sub)`, `getByEmail(email)`, `put(record)`, `delete(sub)`, `deleteAll()`, `list()`, `getMeta(key)`, `setMeta(key, value)` and `close()`. Records are opaque: store their fields as given.

### Several instances

Give all instances the same `SERVER_ID`, client credentials, `stateDir` contents (keys and credential store) and `redisUrl`. Redis carries the denylist, the offline-login cutoffs, the authorization codes and the WebSocket fan-out, so a back-channel logout at one instance reaches sockets on every instance.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `serverId` | required | This server's UUID (`SERVER_ID`). Sent as `X-Server-Id` on every call |
| `issuer` | required | License server URL |
| `audience` | required | This customer's audience at the license server |
| `clientId`, `clientSecret` | required | Client credentials at the license server |
| `stateDir` | required | Offline signing key, JWKS cache, lease, runtime state, credential store |
| `publicUrl` | `audience` | Public URL of this server: the issuer of offline tokens, and the `htu` of offline proofs |
| `redirectUris` | `[]` | Extra redirect URIs besides those on `publicUrl`'s origin |
| `offlineLogin` | `false` | Store credentials at online logins and allow offline logins |
| `offlineStoreKey` | required with `offlineLogin` | At least 16 characters; keep it out of `stateDir` |
| `credentialStore` | SQLite | Custom adapter (above) |
| `redisUrl` | none | Shared state for several instances |
| `rateLimits` | account 10/min, IP 30/min | Login form rate limits (offline logins included) |
| `trustedProxies` | `[]` | Reverse proxies whose `X-Forwarded-For` is believed: IP addresses, CIDR ranges (`10.0.0.0/8`) or `loopback`. The client is the first untrusted address from the right. Without it the header is ignored, so behind a reverse proxy set it, or all users share the proxy's IP rate limit (a warning is logged once) |
| `loginForm` | | `{ title, css, logoUrl }` theme for the form |
| `allowInsecureLocalhost` | `false` | Development only: allow `http://` on `*.localhost`. Logs a warning |
| `log`, `fetch` | console, global | Hooks |

### Timers

| Option | Default | What it controls |
| --- | --- | --- |
| `accessTokenTtlSeconds` | 300 | The license server's access token lifetime. Sizes how long revocations are kept |
| `offlineTokenTtlSeconds` | 900 | Lifetime of offline access tokens |
| `leaseFetchIntervalSeconds` | 3600 | Lease refresh while online |
| `accountSyncIntervalSeconds` | = lease interval | Account sync while online |
| `healthCheck.intervalSeconds` | 15 | License server health check |
| `healthCheck.failuresToOffline` / `successesToOnline` | 3 / 2 | Hysteresis of the mode switch |
| `healthCheck.timeoutMs` | 5000 | Timeout of one health check |
| `offlineSessionMaxAgeSeconds` | 43200 (12 h) | How long after its login a session may continue offline |
| `reauthGraceSeconds` | 600 | After recovery, how long offline-login sessions keep working before `reauth_required` |
| `leewaySeconds` | 30 | Clock-skew leeway for token checks |
| `jwksRefetchMinIntervalSeconds` | 30 | Rate limit for JWKS refetches on an unknown `kid` |
| `authorizationCodeTtlSeconds` | 60 | Lifetime of authorization codes |
| `webSocket.intervalSeconds` / `authTimeoutSeconds` | 30 / 10 | Ping interval (two missed pongs close the socket), and time allowed for the `auth` message |

Durations may be fractional, which the tests use to run timers in milliseconds.

## Development

```sh
npm test   # Redis tests need TEST_REDIS_URL; skipped otherwise
```

The tests run against a protocol fake of the license server (`test/fake-license-server.js`). The contract and E2E tests at the repo root run against the real one.

This package works on its own: it must not import from sibling packages.
