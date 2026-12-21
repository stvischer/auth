## Why

The central auth system (`add-central-auth-single-session`) only shows its behaviour when every part runs at once: the license server, at least one customer server, a browser client, MariaDB and Redis. Its most important features (a second login displacing the first, the push signal reaching the old tab, the offline fallback taking over and handing back) depend on timing, on outages and on several browsers. Nobody can try them by hand today, and each developer would have to wire the stack up differently. A shared, one-command local sandbox gives developers, reviewers and stakeholders the same place to see these flows work, to reproduce bugs, and to try failures on purpose.

## What Changes

- Add a **local sandbox** under `sandbox/` (not published, not an npm package) that starts the whole system with one command: license server, two customer servers, MariaDB, Redis and a reverse proxy, all in Docker Compose. Each part runs from the workspace source and reloads on change.
- Give every service a **stable URL** on `*.localhost` (`license.localhost`, `customer-a.localhost`, `customer-b.localhost`), the same URL from the browser and from inside the containers, so OIDC issuer and redirect URIs match without per-machine edits.
- **Seed known data** on start: two customers with different settings (customer A with `offlineLogin` on, customer B with it off), their licenses and OAuth clients, and named test accounts with documented passwords. A reset command brings the data back to this state.
- Add a **fast timing profile** that shortens the long timers (access token TTL, lease grace period, health check interval, re-auth grace time) so outage and expiry flows can be tried in minutes, not days. The normal timings stay one switch away.
- Add a **demo app**, served by each customer server, that uses `@<scope>/auth-client` and shows what the system is doing: user and `sid`, online/offline mode, WebSocket state, leader or follower tab, token expiry, a live log of event-bus events, and a button that calls a protected API.
- Add **fault injection**: cut a customer server's link to the license server (and only that customer's), block the back-channel, block the WebSocket, add latency, shift a customer server's clock, and expire the lease early. Faults are controlled from a CLI and from a panel in the demo app.
- Add a `sandbox` **CLI** (`up`, `down`, `reset`, `status`, `logs`, `fault …`, `heal`) and a README with step-by-step walkthroughs for the main scenarios.

## Capabilities

### New Capabilities
- `sandbox-stack`: Starting, stopping and resetting the full local stack: services, stable hostnames, source mounting with reload, seed data, timing profiles, health/status reporting and the CLI.
- `sandbox-demo-app`: The browser demo app served by each customer server, the protected demo API, and what the app must show about session, mode, tabs and events.
- `sandbox-fault-injection`: Controlled, reversible failures between the parts of the stack (license-server link, back-channel, WebSocket, latency, clock skew, lease expiry), per customer server, from the CLI and the demo app panel.

### Modified Capabilities
<!-- None: there are no archived specs yet. The sandbox relies on configuration options of the packages proposed in add-central-auth-single-session; see Impact. -->

## Impact

- **New code**: `sandbox/` with the Compose file, proxy config, seed script, demo app, CLI and README. Nothing in it is published, and the three packages must not import from it.
- **Dependency on `add-central-auth-single-session`**: the sandbox runs the three packages, so it can only be finished alongside or after them. It needs these settings to be configurable: access-token TTL, lease grace period, lease fetch interval, offline access-token lifetime, health-check interval and failure/success thresholds, re-auth grace time and `offlineSessionMaxAge`, plus permission to use plain-HTTP `*.localhost` issuer and redirect URIs in development. Most are already configurable in that design; the health-check timings and the HTTP allowance need to be added there.
- **Overlap**: task 1.6 of that change (docker-compose for MariaDB and Redis) is absorbed into this sandbox.
- **Developer tooling**: Docker with Compose v2 is required. New dev-only images: Caddy (reverse proxy), Toxiproxy (fault injection), MariaDB, Redis.
- **Later work**: the automated E2E tests (section 10 of that change) can run on the same stack, but building that harness is not part of this change.
- **Security**: seed passwords and the at-rest encryption key in the sandbox are fixed, public test values; signing keys are generated per sandbox and never committed. The README and the startup banner say none of them may be used outside the sandbox.
