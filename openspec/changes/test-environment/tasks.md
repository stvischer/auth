## 0. Prerequisites in the auth change

- [x] 0.1 Confirm with `add-central-auth-single-session` that every setting in the timing table (design S5) is a configuration option of its package, and add the missing ones there (health-check interval and thresholds, lease fetch interval, offline token lifetime)
- [x] 0.2 Add a development flag to the license server that allows `http://` issuer and redirect URIs on `*.localhost` only, and to `@<scope>/auth-server` for its offline issuer
- [x] 0.3 Mark task 1.6 of the auth change (docker-compose for MariaDB and Redis) as replaced by this change

## 1. Stack skeleton

- [x] 1.1 Create `sandbox/` with README stub, `compose.yaml`, and a root `package.json` script `sandbox` that runs `node sandbox/cli.mjs`
- [x] 1.2 Add a sandbox network with a fixed subnet, plus `mariadb` (11.4 LTS, `utf8mb4`, health check with `healthcheck.sh --connect --innodb_initialized`) and `redis` services with health checks and named volumes
- [x] 1.3 Add the `deps` one-shot service that runs `npm ci` at the repo root inside Linux into a named `node_modules` volume
- [x] 1.4 Add a Node base image (Node 20, libfaketime installed but not preloaded) used by all Node services
- [x] 1.5 Add the `license-server` service: repo mounted read-only, `node --watch`, migrations on start, signing keys in a named volume, health check on discovery

## 2. Hostnames and routing

- [x] 2.1 Add the `proxy` service (Caddy) with `SANDBOX_HTTP_PORT` mapped to the same port inside, and network aliases `license.localhost`, `customer-a.localhost`, `customer-b.localhost`, `control.localhost`
- [x] 2.2 Write the Caddyfile: route each hostname to its service, and send `/auth/events` on the customer hosts to the uplink `events` proxy
- [x] 2.3 Verify that discovery fetched from the host and from inside a container returns the same issuer (spec: stable hostnames)

## 3. Sandbox customer server

Moved to change `customer-server`; track them there. Leave unchecked here and drop at archive.

- [x] ~~3.1 Create `sandbox/customer-server/` as a plain Node `http` app that mounts the `@<scope>/auth-server` endpoints from config in environment variables~~ → `customer-server` sections 1 and 4
- [x] ~~3.2 Add `GET /api/whoami` (sub, sid, iss, amr, exp, instance name) and `GET /api/slow?ms=` (capped at 30000) behind `@<scope>/auth-server`~~ → `customer-server` section 2
- [x] ~~3.3 Serve `sandbox/demo-app/` at `/` and `packages/client/src` at `/vendor/auth-client/`~~ → `customer-server` section 3
- [x] ~~3.4 Add `customer-a` and `customer-b` services from the same image with their own env (`SERVER_ID` from `sandbox/customers/<customer>.env`, client id, audience, `offlineLogin`, offline key volume) and health checks on `/healthz` (not `/auth/status`: offline mode is a healthy state, see `customer-server` design C8)~~ → `customer-server` section 5
- [x] ~~3.5 Add the optional `multi` Compose profile with `customer-a-2`, Redis adapters on, and Caddy round-robin for customer A~~ → `customer-server` section 8

## 4. Fault proxies

- [x] 4.1 Add `uplink-a` and `uplink-b` (Toxiproxy) with fixed IPs and a config file defining the `license`, `backchannel` and `events` proxies
- [x] 4.2 Point `license.localhost` to the matching uplink in each customer server via `extra_hosts`, and `backchannel-a` / `backchannel-b` to the uplinks in the license server
- [x] 4.3 Verify login, back-channel logout and the WebSocket all work through the uplinks with no faults set

## 5. Seed data and timing profiles

- [x] 5.1 Write `sandbox/seed.json` with customers A and B, licenses, OAuth clients (redirect URIs, audiences, back-channel URIs) and accounts `alice@a.test`, `bob@a.test`, `carol@b.test` with password `sandbox`
- [x] 5.5 Replace the seed with `sandbox/seeds/ruefa.json`: two companies both named "Ruefa" with fixed UUIDs as customer ids, standard password `!!Abcd123`, and a `sandbox` slot per company that `sandbox/seed-file.mjs` maps for the CLI, control service and walkthrough tests
- [x] 5.2 Run the license server's seeding CLI from `up` when the database is empty
- [x] 5.3 Write `sandbox/profiles/fast.env` and `real.env` with the timing values from design S5, including the per-license grace period applied at seeding
- [x] 5.4 Name all fixed secrets `SANDBOX_ONLY_…` and add the startup warning banner

## 6. CLI

- [x] 6.1 Implement `up [--profile fast|real]`: port check, `*.localhost` resolution check, `/mnt/` path warning on WSL, `docker compose up`, wait for health (5 min timeout), seed, print URLs, accounts and profile
- [x] 6.2 Implement `down`, `logs [service]` and `reset` (drop all volumes except `deps`, then `up`)
- [x] 6.3 Implement `status` and `status --json`: service health, per-customer mode, lease expiry and last sync from `/auth/status`, active profile, active faults from the control service
- [x] 6.4 Implement `account add <email> --customer <a|b>` through the seeding CLI
- [x] 6.5 Exit with non-zero codes and print the last log lines of the failing service on errors

## 7. Control service and faults

- [x] 7.1 Create `sandbox/control/`: Node `http` service with CORS limited to the customer demo origins, no Docker socket
- [x] 7.2 Add endpoints to set and clear `cut`, `hang` and `latency` on each uplink proxy, and to list active faults
- [x] 7.3 Add license endpoints: suspend, resume and set grace period, through the license server's seeding CLI
- [x] 7.4 Wire CLI `fault <path> cut|hang|latency <ms> --customer <a|b>` and `license suspend|resume|grace` to the control service
- [x] 7.5 Implement `fault license-down` (stop the container) in the CLI
- [x] 7.6 Implement `fault clock <offset> --customer <a|b>`: restart the customer server with `LD_PRELOAD`, `FAKETIME` and `FAKETIME_DONT_FAKE_MONOTONIC=1`, and record it so `status` and the control service report it
- [x] 7.7 Implement `heal [--customer <a|b>]`: clear all toxics, enable all proxies, start the license server, restart skewed customer servers without the preload

## 8. Demo app

- [x] 8.1 Create `sandbox/demo-app/index.html` with an import map for `@<scope>/auth-client` and a single ES module entry
- [x] 8.2 Build the session card (logged in, sub, sid, issuer, expiry countdown) from client state and `authenticated` / `tokenRefreshed` events
- [x] 8.3 Show mode, WebSocket state and tab role (`leader` / `follower` / `single-tab`), updated live
- [x] 8.4 Add the event log with a `'*'` listener, newest first, and a clear button
- [x] 8.5 Add the `forcedLogout` dialog, the offline banner on `modeChanged` and the re-auth prompt on `reauthRequired`
- [x] 8.6 Add actions: login, logout, call `whoami`, call `slow`, open new tab, showing status and body of each API response
- [x] 8.7 Add the fault panel: list active faults, set and clear network faults and license actions for its own customer, show clock skew read-only

## 9. Verification and docs

- [ ] 9.1 Walk through every scenario in the three sandbox specs by hand on a clean checkout and fix what fails
- [x] 9.2 Walk through the key auth scenarios in the sandbox: displacement across browsers, displacement with the WebSocket blocked, back-channel blocked, outage with offline continuation and offline login, recovery with re-auth, lease expiry, license suspension, multi-tab logout. Covered by `npm run sandbox:walkthrough` (lease expiry added 2026-12-21); all pass on ports 8080 and 8083
- [x] 9.3 Repeat the outage and recovery walkthrough with the `real` profile. Walkthrough test 7.4 passes with `real` (2026-12-21, 11 min); it found and led to fixing the re-auth timer firing early after a restart during an outage (`@stvischer/auth-server`)
- [ ] 9.4 Test the stack on Linux, macOS and Windows with WSL2, and with `SANDBOX_HTTP_PORT=8080`
- [x] 9.5 Write `sandbox/README.md`: prerequisites, supported browsers, hosts-file fallback, commands, test accounts, timing profiles, fault reference, and step-by-step walkthroughs for the scenarios in 9.2, with the warning that all credentials are for sandbox use only
- [x] 9.6 Link the sandbox README from the root README and the auth change's onboarding docs
