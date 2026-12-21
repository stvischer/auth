## ADDED Requirements

### Requirement: One command starts the full stack
The sandbox SHALL start the license server, two customer servers (customer A and customer B), MariaDB, Redis, the reverse proxy, the fault-injection proxies and the control service with the single command `npm run sandbox -- up`, run from the repository root. The command MUST wait until every service reports healthy, then print the service URLs, the seeded test accounts, the active timing profile and a warning that all credentials are for sandbox use only. It MUST exit with a non-zero code if any service is not healthy within 5 minutes.

#### Scenario: Clean start
- **WHEN** a developer with Docker and Compose v2 runs `npm run sandbox -- up` on a fresh checkout
- **THEN** all services start, the command prints the URLs of the license server, customer A, customer B and the control service, plus the test accounts, and exits with code 0

#### Scenario: A service does not become healthy
- **WHEN** the license server fails to start (for example because of a syntax error in its source)
- **THEN** `up` prints which service is unhealthy with its last log lines and exits with a non-zero code

#### Scenario: Port check
- **WHEN** the configured HTTP port is already in use on the host
- **THEN** `up` stops before starting any container and says which port is busy and how to choose another with `SANDBOX_HTTP_PORT`

### Requirement: Stable hostnames shared by browser and containers
Each part of the stack SHALL be reachable at a fixed `*.localhost` URL (`license.localhost`, `customer-a.localhost`, `customer-b.localhost`, `control.localhost`, with the port appended when `SANDBOX_HTTP_PORT` is not 80). The same URL MUST work from the host browser and from inside every container, so the OIDC issuer, redirect URIs and audiences are identical everywhere.

#### Scenario: Issuer matches everywhere
- **WHEN** the stack is up
- **THEN** the `issuer` in `http://license.localhost/.well-known/openid-configuration` fetched from the host equals the issuer each customer server reports in `/auth/status`, and equals the `iss` of tokens issued to the demo app

#### Scenario: Custom port
- **WHEN** the stack is started with `SANDBOX_HTTP_PORT=8080`
- **THEN** every URL printed and used by the services includes `:8080`, and login works end to end

#### Scenario: Hostname resolution check
- **WHEN** `customer-a.localhost` does not resolve to a loopback address on the host
- **THEN** `up` prints the hosts-file lines needed to fix it

### Requirement: Packages run from workspace source
The license server and customer servers SHALL run the three packages directly from the workspace source. A change to a source file of a package MUST restart the services that use it without rebuilding images, and without losing data in MariaDB, Redis or the fault proxies.

#### Scenario: Edit a package
- **WHEN** a developer edits a file in `packages/server-integration/src` while the stack is up
- **THEN** customer A and customer B restart with the change within 10 seconds, and seeded data and active faults are unchanged

#### Scenario: Edit the client library
- **WHEN** a developer edits a file in `packages/client/src`
- **THEN** reloading the demo app in the browser loads the changed code without any build step

### Requirement: Known seed data
On first start and after every reset, the sandbox SHALL contain exactly the data of the seed file `sandbox/seeds/ruefa.json`: two companies, both named "Ruefa", which the license server knows only by their fixed UUIDs. The company `66b9ea1b-399f-4d1b-8095-aabe2e825a9c` belongs to customer A (active license, `max_sessions` 1, `offlineLogin` enabled, accounts `alice@a.test` and `bob@a.test`). The company `06315731-a391-4159-a397-91accf345e59` belongs to customer B (active license, `max_sessions` 1, `offlineLogin` disabled, account `carol@b.test`). All accounts use the standard password `!!Abcd123`. Each company has one registered OAuth client whose redirect URIs, audience and back-channel URI match its customer server's hostname. The sandbox CLI and control service MUST resolve a company's UUID from the seed file, never from its name.

#### Scenario: Log in with a seeded account
- **WHEN** a user opens `http://customer-a.localhost` and logs in as `alice@a.test` with password `!!Abcd123`
- **THEN** the login succeeds and the demo app shows `alice@a.test` as logged in

#### Scenario: Companies with the same name stay apart
- **WHEN** a developer runs `npm run sandbox -- license suspend --customer a`
- **THEN** only the license of company `66b9ea1b-399f-4d1b-8095-aabe2e825a9c` is suspended, and logins at customer B still work

#### Scenario: Account of another customer
- **WHEN** a user opens customer B's demo app and logs in as `alice@a.test`
- **THEN** the login is rejected, because the account does not belong to customer B

#### Scenario: New account needs one online login before offline login
- **WHEN** a developer runs `npm run sandbox -- account add dave@a.test --customer a` and cuts customer A's `license` link before Dave has logged in
- **THEN** Dave can't log in at customer A; after healing the link and logging in once online, Dave can log in at customer A while the link is cut

### Requirement: Reset to the seeded state
`npm run sandbox -- reset` SHALL remove all sandbox data (database, Redis, generated signing keys, leases, the customer servers' stored credentials, offline journals and fault settings), keep the installed dependencies, and start the stack again with fresh seed data and freshly generated keys.

#### Scenario: Reset after testing
- **WHEN** a developer has logged in, displaced sessions and left a fault active, then runs `reset`
- **THEN** the stack comes back with only the seed data, no sessions, no active faults, and new signing keys

### Requirement: Timing profiles
The sandbox SHALL offer a `fast` profile and a `real` profile, chosen with `up --profile fast|real`, `fast` by default. The `real` profile MUST use the default timings of the auth design. The `fast` profile MUST use: access-token TTL 60 s, lease grace period 10 min, lease fetch interval 30 s, health check every 3 s (3 failures to go offline, 2 successes to go online), offline access-token lifetime 2 min, `offlineSessionMaxAge` 30 min, and re-auth grace 30 s. Changing the profile MUST NOT need a reset.

#### Scenario: Fast profile by default
- **WHEN** the stack is started without `--profile`
- **THEN** access tokens issued to the demo app expire 60 seconds after issue, and `status` reports the profile `fast`

#### Scenario: Switch to real timings
- **WHEN** a developer runs `up --profile real` on a running stack
- **THEN** the affected services restart with the real timings, seeded data stays, and `status` reports the profile `real`

### Requirement: Status report
`npm run sandbox -- status` SHALL show, for each service, whether it is running and healthy; for each customer server, its mode (`online`/`offline`), its lease expiry and its last account sync; the active timing profile; and every active fault. With `--json` it MUST print the same data as JSON, so scripts can use it.

#### Scenario: Status while a fault is active
- **WHEN** customer A's link to the license server is cut and customer A has switched to offline mode
- **THEN** `status` shows customer A as `offline` with its lease expiry, customer B as `online`, and lists the active fault

### Requirement: Stop and logs
`npm run sandbox -- down` SHALL stop all sandbox containers and keep the data. `npm run sandbox -- logs [service]` SHALL follow the logs of one service or of all services.

#### Scenario: Stop and start again
- **WHEN** a developer runs `down` and then `up`
- **THEN** the stack comes back with the same accounts, signing keys and leases as before
