## 1. Skeleton and configuration

- [x] 1.1 Create `sandbox/customer-server/` with `server.mjs`, `config.mjs`, `app.mjs`, `static.mjs` and `test/` (design C1), and add the root script `sandbox:test` running `node --test sandbox/customer-server/test` (C11)
- [x] 1.2 Implement `config.mjs`: one table from environment variable to option, required/optional checks with messages naming the variable, `SERVER_ID` required and checked to be a UUID, audience from `PUBLIC_URL`'s origin, `allowInsecureLocalhost` on, `OFFLINE_STORE_KEY` required when `OFFLINE_LOGIN=true`, timing variables from the profiles (C2)
- [x] 1.3 Log the resolved configuration at start with the client secret and store key masked, and check that `STATE_DIR` is writable
- [x] 1.4 Write config tests: missing `ISSUER_URL`, missing or malformed `SERVER_ID`, offline login without key, malformed timing value, masking, audience derivation

## 2. Routing and demo API (against a fake auth instance)

- [x] 2.1 Write the test fake for the assumed `@scope/auth-server` surface (`handle`, `attach`, `verifyRequest`, `close`; design C4)
- [x] 2.2 Implement `createCustomerServer({ config, auth })` with the routing order from C3: `/healthz`, `/auth/*` to the package, upgrades on `/auth/events` to `attach` and `404` for other upgrade paths, `/api/*`, static, JSON `404`
- [x] 2.3 Pass `verifyRequest` failures through unchanged (status, `WWW-Authenticate` and other headers, body)
- [x] 2.4 Implement `GET /api/whoami` (`sub`, `sid`, `iss`, `amr` defaulting to `[]`, `srv` when present, `exp`, ISO expiry, `instance`) and `405` with `Allow: GET` for other methods (C5)
- [x] 2.5 Implement `GET /api/slow?ms=`: verify first, `400 invalid_ms` outside 0–30000 or non-integer, clear the timer on client disconnect (C5)
- [x] 2.6 Write routing tests: `/auth/*` reaches the package, `/healthz` works when the fake reports offline, error pass-through, whoami fields, slow range checks, revoked token answered without waiting, aborted slow call leaves no pending timer, unknown route

## 3. Static serving

- [x] 3.1 Implement `static.mjs`: path decoding and normalisation, root containment, no dotfiles or listings, fixed content-type table, `Cache-Control: no-store`, `HEAD` support (C6)
- [x] 3.2 Mount `sandbox/demo-app/` at `/` and `packages/client/src` at `/vendor/auth-client/`
- [x] 3.3 Add a placeholder `sandbox/demo-app/index.html` linking to `/auth/status`, unless test-environment section 8 has already created the demo app
- [x] 3.4 Write static tests: index at `/`, client module content type, traversal with `..`, `%2e%2e`, encoded slashes, backslashes and absolute paths, dotfiles, directories

## 4. Entry point and lifecycle

- [x] 4.1 Implement `server.mjs`: read config, create the `@scope/auth-server` instance (adapting the real export names from auth change task 7.2 if they differ from C4), create the server, listen on `PORT`
- [x] 4.2 Handle `SIGTERM`/`SIGINT`: stop accepting connections, `await auth.close()`, exit, with a 3-second forced exit (C9)
- [x] 4.3 Confirm with the auth change that `createAuthServer` starts without a reachable license server (cached or empty state, offline mode) and raise it there if not

## 5. Compose wiring (needs the `@scope/auth-server` online core and login front, auth tasks 7.1–7.10, the relay grant, auth tasks 3.3–3.4, and task 1.10)

- [x] 5.1 Create `sandbox/customers/customer-a.env` and `customer-b.env` with a fixed `SERVER_ID` UUID each and a comment that they are sandbox values, and load them with `env_file` in the customer services
- [x] 5.2 Add `CLIENT_SECRET` values (`SANDBOX_ONLY_…`) for both customers to `compose.yaml` and the matching secrets to `sandbox/seed.json`, or follow the answer to design open question 3
- [x] 5.3 Switch `customer-a` and `customer-b` to `node --watch sandbox/customer-server/server.mjs` with `CLIENT_ID`, `CLIENT_SECRET`, `INSTANCE`, `STATE_DIR=/state` and the existing variables; drop `STUB_ROLE`
- [x] 5.4 Add the named volumes `customer-a-state` and `customer-b-state` mounted at `/state`, and check that `sandbox reset` removes them (C7)
- [x] 5.5 Keep the health check on `/healthz` and no `depends_on` on `license-server` (C8); update test-environment task 3.4's wording to match
- [x] 5.6 Run `npm run sandbox -- up` and check: both customers healthy, the license server lists each customer's `SERVER_ID` for the right customer, `/auth/status` issuer equals discovery, demo page and `/vendor/auth-client/index.js` load, `/api/whoami` answers `401` without a token
- [x] 5.7 Restart customer A with the license server stopped and check that it becomes healthy and reports `offline`
- [x] 5.8 Edit a file in `packages/server-integration/src` and check that both customers restart within 10 seconds and keep their state

## 6. Stub cleanup and cross-change bookkeeping

- [x] 6.1 Remove the customer role from `sandbox/stub/server.mjs` and the `TODO(... section 3)` comment in `compose.yaml`; keep the license role until test-environment task 1.5
- [x] 6.2 Mark test-environment tasks 3.1–3.4 as moved to this change in `openspec/changes/test-environment/tasks.md`, and 3.5 as moved to section 8 below
- [x] 6.3 Add a "Plain Node `http`" section to `packages/server-integration/README.md` that points at `sandbox/customer-server/app.mjs` and `server.mjs` as the reference example
- [x] 6.4 Raise design open question 1 (shared `STATE_DIR` across instances) with the auth change

## 7. End-to-end checks in the sandbox (needs a working license server and client library)

- [x] 7.1 Log in at customer A on its login form, call `/api/whoami` (check `srv` equals customer A's `SERVER_ID`) and `/api/slow?ms=2000`, and compare the answers with the spec scenarios
- [x] 7.2 Displace a session and check `/api/whoami` returns `401 session_revoked`, through the WebSocket and with the `events` path cut
- [x] 7.3 Send a customer B token to customer A's `/api/whoami` and check `invalid_token`
- [x] 7.4 With auth change section 8 available: check that `bob@a.test`, who has never logged in at customer A, can't log in once customer A's `license` link is cut; heal, log in as Alice once online, cut the link again, restart customer A, then log in offline as Alice, call `/api/whoami` and check the offline `iss` and `amr`; restart customer A while offline and check the token is still accepted

## 8. Optional `multi` profile (needs the Redis adapters, auth tasks 7.5 and 7.8)

- [x] 8.1 Add `customer-a-2` under the `multi` profile, sharing `customer-a-state` and `customer-a.env` (same `SERVER_ID`), with `INSTANCE=customer-a-2` and `REDIS_URL`; add `REDIS_URL` to `customer-a` through `compose.multi.yaml` (C10)
- [x] 8.2 Make Caddy and the `uplink-a` `events` proxy spread customer A's traffic over both instances, and add `--profile multi` handling to the CLI
- [x] 8.3 Check that `/api/whoami` answers from both instances and that a back-channel logout at one instance reaches a WebSocket on the other
- [x] 8.4 Document in `sandbox/README.md` that `multi` is online-only until design open question 1 is resolved
