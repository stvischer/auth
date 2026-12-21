## Context

`add-central-auth-single-session` defines three npm packages (`license-server`, `server-integration` as `@<scope>/auth-server`, `client` as `@<scope>/auth-client`) plus MariaDB and Redis. The flows that matter most cross all of them: a login on one browser revokes a session that the license server holds, the license server pushes the revocation to the customer server over the back-channel, and the customer server relays it to the old browser over a WebSocket. The offline fallback adds a circuit breaker, signed leases, synced password hashes and a journal upload on recovery. None of this can be seen with unit tests or with a single package running.

This change adds a local sandbox where all parts run together, where developers and stakeholders can click through the flows, and where failures can be switched on and off. It reuses the packages from their workspace source; it adds no runtime code to them.

Constraints:
- The OIDC issuer URL must be the same string for the browser, the customer servers and the license server, or discovery and token validation fail.
- Some timers in the real design are hours long (72 h lease grace, 12 h offline session age).
- The packages stay independent (D1 of the auth change). The sandbox may depend on them; they must never depend on the sandbox.
- Developers work on Linux, macOS and Windows with WSL2.

## Goals / Non-Goals

**Goals:**
- `npm run sandbox -- up` brings up a working system in a few minutes on a clean machine with Docker, and prints the URLs and test accounts.
- Every scenario in the auth change's specs can be reproduced by hand, including outages, displaced tabs and lease expiry, within minutes.
- Failures are targeted (one customer server, one link) and always reversible with `heal`.
- Code changes in any package show up in the sandbox without rebuilding images.

**Non-Goals:**
- Automated E2E tests and their harness. The stack is built so that a later harness can drive it (stable URLs, CLI with exit codes, JSON status), but writing the tests stays in the auth change, section 10.
- A hosted or shared staging environment.
- Production-like deployment: no TLS certificates, no HA, no secrets management.
- Testing the published tarballs. That is the install test (task 10.8 of the auth change).
- An admin UI for customers and licenses beyond the few license actions the fault panel needs.

## Decisions

### S1: Docker Compose plus a Node CLI
The stack is one `sandbox/compose.yaml`. A small Node script, `sandbox/cli.mjs`, wraps it and is run from the repo root as `npm run sandbox -- <command>`. The CLI adds what Compose can't do alone: wait for health, run seeding, talk to Toxiproxy, apply timing profiles and print status.

Services:

| Service | Role |
|---|---|
| `proxy` | Caddy, the only service with a host port. Routes by hostname. |
| `license-server` | `@<scope>/license-server` from source |
| `customer-a`, `customer-b` | Sandbox customer servers built on `@<scope>/auth-server` from source, serving the demo app |
| `uplink-a`, `uplink-b` | One Toxiproxy per customer server, for fault injection (S4) |
| `control` | Small HTTP service that the demo app's fault panel calls (S6) |
| `mariadb`, `redis` | Data stores (MariaDB 11.4 LTS, the same major version as production) |
| `deps` | One-shot job: `npm ci` inside Linux into a named volume |

- *Alternative:* a Node-only process manager without containers. Rejected because the hostname setup (S2) and network faults (S4) need control over DNS and network paths.
- *Alternative:* a Makefile. Rejected because it doesn't run on plain Windows and gives no structured output.

### S2: One hostname per part on `*.localhost`, identical inside and outside Docker
Browsers resolve any `*.localhost` name to the loopback address, and they treat it as a secure context, so WebCrypto, Web Locks and BroadcastChannel work over plain HTTP.

- From the browser: `http://license.localhost`, `http://customer-a.localhost`, `http://customer-b.localhost`, `http://control.localhost`. Caddy routes them.
- Inside the Docker network, the same names must lead to the same services. Caddy gets these names as network aliases, so a container calling `http://customer-a.localhost` reaches Caddy, which routes as usual.
- The customer servers are the exception: their name for `license.localhost` points to their own uplink (S4) via `extra_hosts` and a fixed IP on the sandbox network. The uplink forwards to Caddy, so the issuer string stays the same.
- Port: `SANDBOX_HTTP_PORT` (default 80). Caddy listens on the same port inside the network as on the host, so a URL like `http://license.localhost:8080` works in both places.
- *Alternative:* separate internal URLs for container-to-container calls. Rejected because the issuer in tokens and discovery would not match the URL the customer server was configured with.
- *Alternative:* local TLS with a generated CA (`mkcert`). It is closer to production, but it needs a CA install on every machine. Kept as an option if the license server refuses HTTP issuers (see Risks).

### S3: Packages run from workspace source with reload
- The repo root is mounted read-only into the Node containers. `node_modules` comes from the `deps` volume, built inside Linux so native modules (argon2) match the container.
- Node services run with `node --watch`, so editing a package restarts the affected service. MariaDB, Redis and Toxiproxy state survive the restart.
- The demo app loads `@<scope>/auth-client` as plain ES modules through an import map; the customer server serves `packages/client/src` at `/vendor/auth-client/`. No bundler is needed, because the client package has no dependencies and uses only browser APIs.
- *Alternative:* build images with the packages copied in. Rejected because every change would need an image rebuild.

### S4: Network faults through one Toxiproxy per customer server
Each customer server gets its own Toxiproxy container (`uplink-a`, `uplink-b`) with three proxies:

| Proxy | Path | Used for |
|---|---|---|
| `license` | customer server → license server | health check, token endpoint, JWKS, leases, account sync, journal upload |
| `backchannel` | license server → customer server | back-channel logout |
| `events` | browser → customer server, only `/auth/events` | the session WebSocket |

- The license server reaches the back-channel through the uplink because each customer's registered `backchannel_logout_uri` points at `backchannel-a` / `backchannel-b`, which resolve to the uplink. This is registration data, so it needs no code change.
- Caddy sends `/auth/events` on `customer-*.localhost` to the uplink's `events` proxy, and all other paths straight to the customer server. That way the WebSocket can be cut while API calls still work.
- Faults are Toxiproxy operations: disable a proxy (connection refused), `timeout` toxic (hangs), `latency` toxic. `heal` removes all toxics and enables all proxies.
- Separate uplinks keep faults per customer: cutting customer A from the license server leaves customer B online, which shows that the fallback is per customer server.
- *Alternative:* `docker stop license-server`. Kept as an extra command (`fault license-down`), but it can't target one customer and it loses the "license server is fine, only the network is broken" case.
- *Alternative:* one shared Toxiproxy. Rejected because both customer servers would reach `license.localhost` through the same listener, so faults couldn't be told apart.

### S5: Timing profiles
Two profiles, chosen with `up --profile fast|real` (default `fast`). They only set environment variables that the packages read as configuration.

| Setting | `real` | `fast` |
|---|---|---|
| Access-token TTL | 5 min | 60 s |
| Lease grace period (per license, seeded) | 72 h | 10 min |
| Lease fetch interval | 1 h | 30 s |
| Health check interval / to offline / to online | 15 s / 3 / 2 | 3 s / 3 / 2 |
| Offline access-token lifetime | 15 min | 2 min |
| `offlineSessionMaxAge` | 12 h | 30 min |
| Re-auth grace after recovery | 10 min | 30 s |

- The relations between the values stay the same (access TTL < offline token < re-auth grace < lease), so the fast profile exercises the same ordering of events.
- `sandbox status` always prints the active profile, so nobody mistakes fast-profile behaviour for a bug.
- *Alternative:* fake time for the whole stack. Rejected as the main mechanism because it is fragile across Node, MariaDB and Redis. Fake time is used only for the targeted clock-skew fault (S7).

### S6: Control service and fault panel
- `control` is a small Node HTTP service (`control.localhost`). It exposes the network faults (it calls the Toxiproxy APIs), license actions (suspend, resume, set grace period, via the license server's seeding CLI against MariaDB) and a status summary. CORS allows only the `customer-*.localhost` origins.
- The demo app shows a collapsible **fault panel** that calls `control`. The CLI uses the same service, so panel and CLI never disagree.
- Clock skew needs a container restart, and `control` has no Docker socket on purpose (S7), so clock skew is CLI only. The panel shows it as active but can't change it.
- *Alternative:* give the panel Docker access through the Docker socket. Rejected: mounting the socket gives that container root on the host, too much even for a local tool.

### S7: Clock skew with libfaketime, CLI only
`sandbox fault clock customer-a +2h` restarts that customer server with `LD_PRELOAD` libfaketime and `FAKETIME=+2h`, plus `FAKETIME_DONT_FAKE_MONOTONIC=1` so Node's timers keep working. `heal` restarts it without the preload. This exercises the 30 s leeway, the "lease `iat` in the future" check and the license server's drift alert.

### S8: Seed data and reset
- On first `up`, the CLI runs migrations and the license server's seeding CLI (task 2.2 of the auth change) with `sandbox/seeds/ruefa.json`. It holds two companies, **both named "Ruefa"**, so nothing in the stack can rely on the name; the license server knows them by their customer id, a fixed UUID:
  - **Ruefa `66b9ea1b-399f-4d1b-8095-aabe2e825a9c`** on customer A: license active, `max_sessions` 1, `offlineLogin: true`, accounts `alice@a.test` and `bob@a.test`.
  - **Ruefa `06315731-a391-4159-a397-91accf345e59`** on customer B: license active, `max_sessions` 1, `offlineLogin: false`, account `carol@b.test`.
  - All accounts use the standard password `!!Abcd123` (`sandboxDefaultPassword` in the file, also the default for `sandbox account add`). Redirect URIs, audiences and back-channel URIs match S2 and S4.
  - Each company carries `"sandbox": "a"|"b"`, which the license server ignores. `sandbox/seed-file.mjs` reads it so the CLI, the control service and the walkthrough tests map `--customer a|b` to the UUID. The UUIDs are written only in the seed file.
- The license server's signing keys and each customer server's offline key are generated on first start into named volumes. They are not committed. The at-rest encryption key for synced hashes is a fixed value in `compose.yaml`, marked as a test value.
- `sandbox reset` drops all volumes except `deps`, then runs `up` again. `sandbox account add <email> --customer a` creates an account that has never logged in at customer A, to show that offline login needs one online login there first (auth change D13). Each customer server's `SERVER_ID` comes from `sandbox/customers/<customer>.env` (change `customer-server`).

### S9: Sandbox customer server
`sandbox/customer-server/` is a minimal Node `http` app (no framework, matching the "plain `http` usage" the auth change documents) that:
- mounts the `@<scope>/auth-server` endpoints (`/auth/status`, `/auth/events`, `/auth/offline/*`, back-channel logout);
- protects `GET /api/whoami` (returns `sub`, `sid`, `iss`, `amr`, token expiry, and which instance answered) and `GET /api/slow?ms=` (for in-flight request cancellation);
- serves the demo app and `/vendor/auth-client/`.

The same image runs as `customer-a` and `customer-b` with different environment variables. An optional Compose profile, `multi`, runs a second instance of customer A (`customer-a-2`) behind Caddy's round-robin, with the Redis adapters on, to show revocations and WebSocket fan-out across instances.

### S10: Demo app shows internals on purpose
The demo app is a debugging view, not a product UI. One page with:
- session card: logged in or not, `sub`, `sid`, issuer (central or offline), access-token expiry countdown;
- mode badge (`online` / `offline`) and WebSocket state;
- tab role (`leader` / `follower` / `single-tab`) and the number of known tabs;
- event log: every event-bus event (`'*'` listener) with time and payload, newest first, with a clear button;
- actions: log in, log out, call `/api/whoami`, call `/api/slow`, open a new tab;
- a dialog on `forcedLogout` and a banner on `modeChanged(offline)`, as the auth change's README examples describe;
- the fault panel (S6).

It is plain HTML and ES modules, served from `sandbox/demo-app/`, with no build step.

## Risks / Trade-offs

- [The OIDC provider library refuses `http://` issuers or redirect URIs] → The license server gets a development flag that allows HTTP on `*.localhost` only. If that is not enough, switch to S2's TLS alternative with `mkcert`.
- [Safari and some tools don't resolve `*.localhost` subdomains] → Supported browsers are Chrome, Edge and Firefox. The README lists the `/etc/hosts` lines for other cases. The CLI checks resolution at `up` and prints them if it fails.
- [Port 80 is busy or needs admin rights] → `SANDBOX_HTTP_PORT`. The CLI checks the port before starting.
- [Fast-profile timings hide bugs that only show with real values, such as overflowing timers] → The `real` profile is one flag away. The README walkthroughs say which scenarios to repeat with `real` before release.
- [libfaketime doesn't affect everything in Node] → Only `Date` and wall-clock time are faked, which is what the lease and leeway checks use. The README marks clock skew as best-effort.
- [The sandbox drifts behind the packages' configuration names] → `sandbox up` checks every customer server's `/auth/status` and the license server's discovery before it reports ready, and fails loudly. A later CI job can run `up` + `status`.
- [Test passwords and keys leak into real use] → Fixed values are named `SANDBOX_ONLY_…`, the startup banner warns, and the packages refuse `http://` issuers unless the development flag is set.
- [Docker on WSL2 with the repo on the Windows file system is slow and `--watch` misses changes] → The README says to keep the repo in the WSL file system. The CLI warns when the path starts with `/mnt/`.

## Migration Plan

Nothing to migrate. The sandbox replaces task 1.6 of the auth change (a compose file with only MariaDB and Redis). Packages keep their own `npm test`, which needs no sandbox.

## Open Questions

1. Should `fast` stay the default profile, or should a newcomer see the real timings first?
2. Is the `multi` profile (two customer A instances) worth keeping in this change, or should it wait until the Redis adapters exist?
3. Does the auth change need a written rule that every timing value used here is configurable, so the sandbox doesn't depend on undocumented options?
