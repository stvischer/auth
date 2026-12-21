# Auth sandbox

A local stack for the central auth system, started with one command. It runs:

- the license server (`@stvischer/license-server`) with MariaDB and Redis;
- two customer servers on `@stvischer/auth-server` (`sandbox/customer-server`), each serving the demo app;
- a reverse proxy, one fault-injection "uplink" per customer, and a control service.

The design is in `openspec/changes/test-environment` and `openspec/changes/archive/2026-12-21-customer-server`; the customer server's spec is `openspec/specs/sandbox-customer-server`.

> **Warning:** every password, client secret and key in the sandbox is a public test value (named `SANDBOX_ONLY_…`, plus the standard password `!!Abcd123`). Never use them anywhere else.

## Prerequisites

- Docker with Compose v2 (Docker Desktop on macOS and Windows).
- Node.js 22.5 or later, only for the CLI.
- A browser: Chrome, Edge or Firefox. They resolve `*.localhost` themselves. Safari and command-line tools need this line in the hosts file (`/etc/hosts`, or `C:\Windows\System32\drivers\etc\hosts`):
  `127.0.0.1 license.localhost customer-a.localhost customer-b.localhost control.localhost`
- On Windows, keep the repo inside the WSL file system, not under `/mnt/c`, so that file watching works.

## Commands

Run from the repo root:

```sh
npm run sandbox -- up                        # start, wait for health (5 min max), seed, print URLs and accounts
npm run sandbox -- up --profile real         # production timings instead of the fast ones
npm run sandbox -- up --profile multi        # customer A with two instances (see below); also real,multi
npm run sandbox -- status                    # services, customer modes, leases, last sync, faults (--json too)
npm run sandbox -- logs customer-a           # follow one service's logs
npm run sandbox -- down                      # stop, keep data
npm run sandbox -- reset                     # drop all data (database, keys, customer state) and start fresh
npm run sandbox -- account add dave@a.test --customer a [--password pw] [--name "Dave"]
npm run sandbox -- license show|suspend|resume --customer a
npm run sandbox -- license grace 10m --customer a
```

Is port 80 busy? Use `npm run sandbox -- up --port 8080`. The port is remembered for later commands. Switching the port of an existing sandbox needs no `reset`: `up` notices that the data was seeded for another port and applies the seed file again, which sets clients and licenses back to the seed values and keeps accounts. Ports 2019, 8081, 8082, 8090 and 8474 are used inside the stack and can't be chosen.

The sandbox listens on 127.0.0.1 only, because its secrets are fixed test values and the control service has no login. To reach it from another machine (for example a VM), start it with `SANDBOX_BIND_ADDRESS=0.0.0.0`, and only on a network you trust. On errors the CLI exits non-zero and prints the last log lines of the failing service.

Editing files under `packages/*/src` or `sandbox/customer-server` restarts the affected services within seconds (`node --watch`). Their state stays in named volumes.

## URLs

| URL | What |
| --- | --- |
| <http://customer-a.localhost> | Demo app on customer A (offline login on) |
| <http://customer-b.localhost> | Demo app on customer B (offline login off) |
| <http://license.localhost> | License server (discovery at `/.well-known/openid-configuration`) |
| <http://control.localhost> | Control service for faults and license actions |

The same URLs work inside the containers, so the OIDC issuer is the same everywhere.

## Seed data

`sandbox/seeds/ruefa.json` is seeded when the database is empty (first `up`, and after `reset`). It holds two companies, **both named "Ruefa"**, which the license server tells apart only by their UUID:

| Company | UUID (license server customer id) | Customer server | Offline login |
| --- | --- | --- | --- |
| Ruefa | `66b9ea1b-399f-4d1b-8095-aabe2e825a9c` | customer A, <http://customer-a.localhost> | on |
| Ruefa | `06315731-a391-4159-a397-91accf345e59` | customer B, <http://customer-b.localhost> | off |

The `"sandbox": "a"|"b"` field in the seed file links each company to its customer server. The CLI's `--customer a|b` and the control service resolve the UUID from there (`sandbox/seed-file.mjs`).

## Test accounts

The standard password is `!!Abcd123` (also the default for `sandbox account add`).

| Account | Company | Password |
| --- | --- | --- |
| alice@a.test | Ruefa (customer A) | !!Abcd123 |
| bob@a.test | Ruefa (customer A) | !!Abcd123 |
| carol@b.test | Ruefa (customer B) | !!Abcd123 |

Changed the seed file? Run `npm run sandbox -- reset`; seeding skips a database that already has data.

## The demo app

Every customer serves the same page at `/`. It shows:

- **Session:** logged in or not, user, `sub`, `sid`, issuer, and a token expiry countdown.
- **Connection:** mode (`online`/`offline`), WebSocket state, and the tab role (`leader`, `follower` or `single-tab`).
- **Actions:** log in, log out, `GET /api/whoami`, `GET /api/slow?ms=`, and open a new tab. Each API response is shown with its status and body.
- **Faults:** network faults and license actions for this customer, and clock skew (read-only).
- **Event log:** every client event, newest first.

It also shows a dialog on `forcedLogout`, a "limited mode" banner while offline, and a sign-in prompt on `reauthRequired`.

## Faults

Each customer server has its own Toxiproxy uplink with three paths:

| Path | Between |
| --- | --- |
| `license` | customer server → license server |
| `backchannel` | license server → customer server (back-channel logout) |
| `events` | browser → customer server, `/auth/events` only |

```sh
npm run sandbox -- fault license cut --customer a              # customer A goes offline, B stays online
npm run sandbox -- fault events hang --customer b
npm run sandbox -- fault backchannel latency 2000 --customer a
npm run sandbox -- fault license-down                          # stop the license server for everyone
npm run sandbox -- fault clock +2h --customer b                # skew customer B's clock (libfaketime; restarts it)
npm run sandbox -- heal                                        # undo everything (or --customer a)
```

`cut` closes the path. `hang` accepts connections and never answers. `latency <ms>` delays every response.

## Timing profiles

| Setting | fast (default) | real |
| --- | --- | --- |
| Access-token TTL | 60 s | 5 min |
| Lease grace period (set at seeding) | 10 min | 72 h |
| Lease fetch interval | 30 s | 1 h |
| Health check / failures to offline / successes to online | 3 s / 3 / 2 | 15 s / 3 / 2 |
| Offline access-token lifetime | 2 min | 15 min |
| `offlineSessionMaxAge` | 30 min | 12 h |
| Re-auth grace after recovery | 30 s | 10 min |

The values live in `sandbox/profiles/*.env`. A license's grace period is stored when seeding. When `up --profile` switches profiles, a grace that still has the other profile's value is set to the new one, and that customer's server restarts to fetch a lease with it. A grace set with `license grace` to any other value is kept.

## Walkthroughs

Most of these run automatically with `npm run sandbox:walkthrough` against a running stack (headless Chromium; the stack ends healed). To try them by hand, open the demo app in two browsers, or in a normal window and a private one, which count as two browsers.

1. **Displacement across browsers:** log in as Alice at customer A in browser 1, then in browser 2. Browser 1 shows "Signed out … signed in somewhere else" within about a second. The event log shows `forcedLogout {reason: "superseded"}`.
2. **Displacement with the WebSocket blocked:** `fault events cut --customer a`, then log in again in browser 1. Browser 2 gets no push, because its WebSocket shows `closed`. Its next "Call /api/whoami" ends the session with the same dialog. Then `heal`.
3. **Back-channel blocked:** `fault backchannel cut --customer a`, then log in again in the other browser. The old browser keeps working, because customer A can't hear the revocation. After `heal`, the license server's retry delivers it, and the old browser's next call fails with `session_revoked`.
4. **Outage with continuation and offline login:** with Alice logged in, `fault license cut --customer a`. Within about 10 s the banner says "Limited mode" and `modeChanged {mode: "offline"}` appears. API calls keep working, and tokens are renewed offline. In another browser:
   - Bob (never logged in at A) can't log in: "needs the central login service".
   - Alice can log in offline, which displaces her first browser.
   - Customer B is unaffected.
5. **Recovery with re-auth:** `heal`. Customer A goes online, uploads its journal (`status` shows `journal=0`), and sessions continued from before the outage go back to central refresh. Alice's offline-login session gets "Please sign in again" after the re-auth grace (30 s with `fast`).
6. **Lease expiry:** `license grace 1m --customer a`, wait for the next lease fetch (`status` shows the new expiry), then `fault license cut --customer a`. About a minute later, renewals and logins fail with `license_unavailable`.
7. **License suspension:** `license suspend --customer a`. Every customer A session ends with `forcedLogout {reason: "license_invalid"}`, and logins are refused. `license resume --customer a` undoes it.
8. **Multi-tab logout:** log in, click "Open new tab" twice, and check that one tab is `leader` and the others `follower`, all with the same `sid`. "Log out" in any tab logs out all of them. Closing the leader tab makes another tab leader.
9. **Clock skew:** `fault clock +2h --customer b`. The license server logs a `clock_drift` alert, and customer B's tokens look expired to it. `heal` restores the clock.

## Multiple instances (`--profile multi`)

`up --profile multi` adds `customer-a-2`, a second instance of customer A with the same `SERVER_ID`, client secret and state volume. Both instances share one Redis database for the denylist, authorization codes and WebSocket fan-out. Caddy and the `uplink-a` back-channel and events paths spread traffic round-robin over both, so a back-channel logout received by one instance reaches a WebSocket on the other. `/api/whoami` shows which `instance` answered.

**`multi` is for online scenarios only.** Both instances write the same state directory (lease, runtime state, credential store) without coordination; how instances share offline state is still an open question (`customer-server` design, open question 1). Run `up --profile fast` to go back to one instance.

## Tests

```sh
npm run sandbox:test           # unit tests of the customer server (no Docker)
npm run sandbox:walkthrough    # scenarios above against the running stack
```
