## Context

`test-environment` design S9 describes the sandbox customer server in one paragraph: a minimal Node `http` app that mounts the `@scope/auth-server` endpoints, protects a demo API, serves the demo app and `/vendor/auth-client/`, and runs as `customer-a` and `customer-b` from one image. Today those services run `sandbox/stub/server.mjs` with `STUB_ROLE=customer`, which fakes `/auth/status` with a tiny circuit breaker, accepts any back-channel POST and answers `/auth/events` with JSON instead of a WebSocket.

Current state of the pieces this change builds on:
- `@scope/auth-server` (`packages/server-integration`) is a scaffold. Its spec promises a framework-neutral core (`verifyRequest`, back-channel handler, WebSocket attach, offline endpoints) usable from plain `http` (auth change task 7.2), configured from issuer + audience through discovery (7.1).
- The Compose wiring around the customer services is done: uplinks, `extra_hosts` for `license.localhost`, Caddy routing of `/auth/events` through the `events` proxy, timing profiles in `sandbox/profiles/*.env`, seed data with `customer-a` / `customer-b` clients.
- The demo app (`sandbox/demo-app/`, test-environment section 8) does not exist yet.

Constraints:
- The customer server must not contain auth logic. Everything security-relevant lives in `@scope/auth-server`, so the sandbox tests the package, not a copy of it.
- The repo is mounted read-only into the containers (test-environment S3). Persistent state has to go to a volume.
- The customer server must start while the license server is down, because "restart while offline" is one of the scenarios the sandbox exists to show.
- `node --watch` restarts the process on every package edit, so start-up and shutdown must be quick and must not lose state.

## Goals / Non-Goals

**Goals:**
- A customer server small enough to read in one sitting, that doubles as the reference for "plain `http` usage" of `@scope/auth-server`.
- One code path for every customer; differences come only from environment variables.
- Parts of this change can land in step with the package: online endpoints first, offline endpoints when section 8 of the auth change exists, the `multi` profile when the Redis adapters exist.
- Routing, the demo API and static serving are testable without Docker and without a working license server.

**Non-Goals:**
- The demo app itself (test-environment section 8). This change only serves the folder.
- Any auth behaviour: token validation, revocation, offline fallback, WebSocket protocol. Those are `@scope/auth-server`'s, and their tests live there.
- A framework adapter (Express, Fastify). The sandbox uses plain `http` on purpose.
- Production hardening: TLS, rate limiting beyond what the package does, process supervision.

## Decisions

### C1: Small module layout with an injectable auth instance
```
sandbox/customer-server/
  server.mjs   entry: read config, create auth, create server, listen, handle signals
  config.mjs   environment → { server options, auth-server options }; fails fast
  app.mjs      createCustomerServer({ config, auth }) → http.Server (routing only)
  static.mjs   safe static file handler for two roots
  test/        node:test suites against app.mjs with a fake auth instance
```
`app.mjs` takes the auth instance as a parameter instead of importing `@scope/auth-server` itself. `server.mjs` is the only file that imports the package. Tests pass a fake with the same surface, so routing, the demo API and static serving are tested without keys, a license server or Docker.
- *Alternative:* one file, like the stub. Rejected: it can't be tested without the real package, and the "reference example" would mix sandbox plumbing with integration code.

### C2: Configuration only from environment variables, mapped in one place
`config.mjs` holds a single table from environment variable to option. Required: `SERVER_ID` (a UUID), `ISSUER_URL`, `PUBLIC_URL`, `CLIENT_ID`, `CLIENT_SECRET`, `INSTANCE`, `STATE_DIR`. Optional: `OFFLINE_LOGIN` (default `false`), `OFFLINE_STORE_KEY` (required when `OFFLINE_LOGIN=true`), `REDIS_URL` (turns on the Redis adapters), `PORT` (default 3000) and the timing variables already in `sandbox/profiles/*.env` (`ACCESS_TOKEN_TTL_S`, `OFFLINE_TOKEN_TTL_S`, `LEASE_FETCH_INTERVAL_S`, `HEALTH_CHECK_*`, `OFFLINE_SESSION_MAX_AGE_S`, `REAUTH_GRACE_S`).
- `SERVER_ID` lives in a per-customer `.env` file, `sandbox/customers/customer-a.env` and `customer-b.env`, loaded with Compose's `env_file`, the same way a real customer keeps it in their server's `.env`. The sandbox uses fixed UUIDs, so the license server's server–account links survive `down`/`up`. `@scope/auth-server` validates the UUID too; the customer server checks it first only to fail with a clearer message.
- The audience is derived from `PUBLIC_URL`'s origin, matching `audience: ${CUSTOMER_A_ORIGIN}` in `seed.json`. One source of truth means the two can't drift.
- `allowInsecureLocalhost` (auth change task 1.10) is always on here. It only permits `http://` on `*.localhost`, which is exactly the sandbox's setup, and the package prints its own warning.
- A missing or malformed variable stops the process before it listens, with a message naming the variable. The resolved configuration is logged at start with secrets masked.
- When the option names in `@scope/auth-server` change, only this table changes. That is the "sandbox drifts behind the packages' configuration names" risk from test-environment, contained in one file.
- *Alternative:* a JSON config file per customer. Rejected: Compose and the timing profiles already speak environment variables, and a file would need a mount per customer.

### C3: Request routing order
1. `GET /healthz` → `200 {"ok":true}`. Handled before anything else, so the health check never depends on auth state.
2. `/auth/*` → handed to `@scope/auth-server` (login form `/auth/authorize`, `/auth/token`, `/auth/logout`, status, back-channel logout, offline endpoints). The customer server doesn't list these paths itself; it gives the package the whole prefix. New package endpoints then work without a customer-server change.
3. WebSocket upgrades on `/auth/events` → the package's attach function on the `http.Server`'s `upgrade` event. Other upgrade paths are refused with `404` and the socket closed.
4. `/api/*` → `verifyRequest` first. On failure the customer server writes exactly the status, headers (`WWW-Authenticate`) and body the package returns; it never shapes auth errors itself. On success the claims go to the route.
5. `/vendor/auth-client/*` → static from `packages/client/src`.
6. Everything else under `GET`/`HEAD` → static from `sandbox/demo-app/`, `/` meaning `index.html`.
7. No match → `404 {"error":"not_found"}`.

CORS is not needed: the demo app and the API share an origin. `control.localhost` handles its own CORS.

### C4: Assumed `@scope/auth-server` surface
The customer server needs these from the package (auth change task 7.2 decides the real names):

| Need | Assumed shape |
|---|---|
| Create from options, after discovery or from cache | `await createAuthServer(options)` |
| Handle `/auth/*` HTTP requests, including the login form | `auth.handle(req, res)` → `true` if handled |
| WebSocket endpoint | `auth.attach(httpServer, { path: '/auth/events' })` |
| Protect a route | `await auth.verifyRequest(req)` → `{ ok: true, claims }` or `{ ok: false, status, headers, body }` |
| Clean shutdown | `await auth.close()` (closes sockets, flushes state) |

If the package lands with different names, `server.mjs` adapts them in a few lines and the fake in the tests follows. If the package can't offer one of these (for example `createAuthServer` blocks until discovery succeeds), that is a bug against the package's offline-fallback spec, not something to work around here.

### C5: Demo API
- `GET /api/whoami` returns `{ sub, sid, iss, amr, srv, exp, expiresAt, instance }`. `srv` is the server UUID the login came through (absent in offline tokens if the package doesn't set it). `instance` comes from `INSTANCE`, so the `multi` profile shows which instance answered. `amr` defaults to `[]` when the token has none, so the demo app can tell central from offline tokens by `iss` and `amr` alone.
- `GET /api/slow?ms=<n>`: authenticate first, then wait. `n` must be an integer from 0 to 30000; anything else is `400 {"error":"invalid_ms"}`. Values above 30000 are rejected rather than clamped, so a typo in the demo app is visible.
- `slow` clears its timer when the client disconnects. The forced-logout scenario aborts in-flight `slow` calls in the browser; without the cleanup every aborted call would keep a timer alive for up to 30 s.
- Both answer `405` for other methods, with `Allow: GET`.

### C6: Static serving written here, not pulled in
`static.mjs` is ~50 lines: decode and normalise the path, resolve it under the root, refuse anything that leaves the root (`404`, not `403`, so the layout isn't probed), refuse dotfiles and directory listings, set the content type from a fixed table (`.html`, `.js`, `.mjs`, `.css`, `.json`, `.svg`, `.png`, `.ico`, `.map`), and send `Cache-Control: no-store`.
- `no-store` makes the sandbox-stack scenario "edit the client library → reload shows the change" hold without cache-busting.
- Until the demo app exists, `sandbox/demo-app/index.html` is a placeholder page linking to `/auth/status`, like the stub's. Section 8 of test-environment replaces it.
- *Alternative:* `serve-static` / `sirv`. Rejected: one more dependency in a folder that otherwise needs none, for a handful of files.

### C7: State in a named volume per customer
`STATE_DIR` points at a named volume (`customer-a-state`, `customer-b-state`) mounted at `/state`. The package keeps its persistent files there: offline signing key, JWKS cache, lease, denylist snapshot, the credential store database (users stored at their first login, auth change D13), journal. The customer server only passes the path and checks at start that it is writable.
- `sandbox reset` already drops every volume except `deps`, so it also wipes these, which is what reset should do.
- Keys are generated by the package on first start; nothing is committed (test-environment S8).

### C8: Health means "listening", readiness lives in `/auth/status`
The Compose health check stays on `/healthz` (the shared `x-node-healthcheck`). A customer server that is offline because the license server is down is still healthy: that is a supported state, and `sandbox up` must not fail because of it. `sandbox status` reads mode, lease expiry and last sync from `/auth/status`.
- The customer services keep no `depends_on` on `license-server`, for the same reason. Start order only waits for `deps` and the uplink.
- This replaces test-environment task 3.4's "health checks on `/auth/status`": checking `/auth/status` for health would mark offline mode as unhealthy.

### C9: Fast restarts and clean shutdown
On `SIGTERM` / `SIGINT` (which `node --watch` and `docker compose stop` send), the server stops accepting connections, calls `auth.close()` so WebSocket clients get a normal close and state is flushed, and exits. A 3-second timer forces the exit if something hangs, so a restart stays well inside the 10-second budget of the sandbox-stack spec. Clients reconnect on their own; the client library already handles a closed WebSocket.

### C10: The `multi` profile
`customer-a-2` uses the same image, environment and `customer-a.env` (so the same `SERVER_ID`: it is the same logical server) as `customer-a`, with `INSTANCE=customer-a-2` and `REDIS_URL` set; under the profile, `customer-a` gets `REDIS_URL` too (through an override file, `compose.multi.yaml`, that the CLI adds when `--profile multi` is given). Caddy sends customer A's traffic (and the `events` proxy's upstream) to both instances round-robin.
- Both instances must sign and accept the same offline tokens and see the same stored users, so they share the `customer-a-state` volume. Whether `@scope/auth-server` tolerates two processes on one state directory is open (see Open Questions). Until it does, `multi` is documented as online-only.
- *Alternative:* skip `multi` in this change (test-environment open question 2). Kept, but as the last section, so the rest of the change doesn't wait for the Redis adapters.

### C11: Tests outside the workspaces
`sandbox/` is not a workspace, so root `npm test` doesn't reach it. A root script `sandbox:test` runs `node --test sandbox/customer-server/test`. The tests cover routing order, the error pass-through from `verifyRequest`, the demo API (including the disconnect cleanup in `slow`), static serving and traversal, and config validation. An end-to-end check with the real package runs in the sandbox itself (test-environment task 4.3).

## Risks / Trade-offs

- [The real `@scope/auth-server` API differs from C4] → Only `server.mjs` and the test fake change. The routing and demo API don't depend on the names.
- [`@scope/auth-server` isn't ready when this change starts] → The stub keeps running the services until the online core (auth tasks 7.1–7.7) exists. The customer server and its tests can be written against the fake first; switching Compose over is a separate task.
- [Offline endpoints are missing until auth section 8] → C3 hands the whole `/auth/` prefix to the package, so they appear without a customer-server change. Until then, offline scenarios in the sandbox are not available, and `sandbox status` shows what `/auth/status` reports.
- [Two instances writing one state directory corrupt it] → `multi` is online-only until the package supports shared state or a Redis-backed store for the offline key and lease.
- [Static serving bug exposes files outside the two roots] → Tests for `..`, encoded `%2e%2e`, absolute paths, backslashes and dotfiles. The repo is mounted read-only, so the worst case is reading, not writing, and the sandbox only listens on loopback.
- [`CLIENT_SECRET` is a fixed value in `compose.yaml` and `seed.json`] → Named `SANDBOX_ONLY_…` like the other sandbox secrets and covered by the startup banner.

## Migration Plan

1. Build the customer server against the fake and land it while Compose still runs the stub.
2. When `@scope/auth-server`'s online core is available, switch `customer-a` and `customer-b` to `sandbox/customer-server/server.mjs` and run test-environment task 4.3.
3. Remove the customer role from `sandbox/stub/server.mjs`; the license role stays until test-environment task 1.5.
4. Rollback at any point: point the Compose `command` back at the stub and set `STUB_ROLE=customer`.

## Open Questions

1. Does `@scope/auth-server` accept two processes sharing one `STATE_DIR`, or does the offline key and lease move to Redis in multi-instance setups? This decides whether `multi` can show offline mode. To raise with the auth change.
2. What are the real export names of the package core (C4)? Decided by auth change task 7.2.
3. Should `seed.json` gain a `clientSecret` per client now (needed for every relayed login, refresh and sync), or does the license server generate it at seeding and the CLI pass it on? Tasks assume fixed `SANDBOX_ONLY_…` values.
4. Should the sandbox pre-register the two server UUIDs in `seed.json`, or rely on registration at first use (auth change open question 8)? Tasks assume first use.
