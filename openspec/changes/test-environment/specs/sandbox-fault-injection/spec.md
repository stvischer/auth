## ADDED Requirements

### Requirement: Per-customer network faults
The sandbox SHALL let a developer break the network path between parts of the stack for one customer server at a time, without stopping any service. The paths are: customer server → license server (`license`), license server → customer server back-channel (`backchannel`), and browser → customer server session WebSocket (`events`). For each path the sandbox MUST support `cut` (connections refused), `hang` (connections accepted but no data) and `latency <ms>`.

#### Scenario: Cut customer A from the license server
- **WHEN** a developer runs `npm run sandbox -- fault license cut --customer a`
- **THEN** customer A switches to offline mode after its configured number of failed health checks, and customer B stays online

#### Scenario: Hanging link
- **WHEN** the `license` path of customer A is set to `hang`
- **THEN** customer A's health checks time out and customer A switches to offline mode, the same as with `cut`

#### Scenario: Block the back-channel
- **WHEN** the `backchannel` path of customer A is cut and `alice@a.test` logs in again in a second browser
- **THEN** the first browser's session keeps working against customer A's API until its access token expires, then its refresh fails and it receives `forcedLogout`

#### Scenario: Block the WebSocket
- **WHEN** the `events` path of customer A is cut
- **THEN** the demo app shows the WebSocket as `closed` or `connecting`, and API calls to customer A still work

#### Scenario: Latency
- **WHEN** a latency of 2000 ms is set on customer A's `license` path
- **THEN** logins and refreshes at customer A take at least 2 seconds longer and still succeed

### Requirement: Stop the license server
The sandbox SHALL offer `fault license-down`, which stops the license server container for all customers, and `heal`, which starts it again.

#### Scenario: Full license server outage
- **WHEN** a developer runs `fault license-down`
- **THEN** both customer servers switch to offline mode, and the license server URL is unreachable from the browser

### Requirement: Clock skew on a customer server
The sandbox SHALL offer `fault clock <offset> --customer <a|b>`, which restarts that customer server with its wall clock shifted by the given offset (for example `+2h` or `-90s`). This fault MUST be available from the CLI only.

#### Scenario: Small skew within leeway
- **WHEN** customer A's clock is shifted by `+20s`
- **THEN** tokens from the license server are still accepted by customer A

#### Scenario: Large skew
- **WHEN** customer A's clock is shifted by `-2h`
- **THEN** customer A rejects a newly fetched lease because its `iat` lies in the future, and the license server logs a clock drift alert for customer A

### Requirement: License actions
The sandbox SHALL let a developer suspend and resume a customer's license and set its lease grace period, from the CLI (`license suspend|resume|grace <duration> --customer <a|b>`) and from the fault panel.

#### Scenario: Suspend a license
- **WHEN** customer A's license is suspended while `alice@a.test` is logged in
- **THEN** her session ends with `forcedLogout` and `reason: "license_invalid"`, and new logins at customer A fail

#### Scenario: Lease runs out while offline
- **WHEN** customer A's grace period is set to 60 s, customer A fetches a new lease, and then its `license` path is cut for longer than 60 s
- **THEN** after the lease expires, offline continuation and offline login at customer A fail with `license_unavailable`

### Requirement: Heal restores the normal state
`npm run sandbox -- heal` SHALL remove every active fault: enable all network paths, remove all latency and hang settings, start the license server if it is stopped, and restart customer servers without clock skew. It MUST NOT change license settings or data. `heal --customer <a|b>` SHALL heal only that customer's faults.

#### Scenario: Heal after an outage
- **WHEN** customer A is offline because its `license` path is cut, and the developer runs `heal`
- **THEN** customer A returns to online mode after its configured number of successful health checks, uploads its offline journal, and `status` lists no active faults

### Requirement: Fault panel in the demo app
The demo app SHALL contain a fault panel that shows all active faults and lets the user set and clear the network faults and license actions of its own customer server. Clock skew MUST be shown when active but MUST NOT be changeable from the panel. The CLI and the panel MUST use the same control service, so both always show the same state.

#### Scenario: Set a fault from the panel
- **WHEN** a user cuts customer A's `license` path in the fault panel
- **THEN** `npm run sandbox -- status` lists the same fault, and customer A switches to offline mode

#### Scenario: Clock skew is read-only in the panel
- **WHEN** a clock skew is active on customer A
- **THEN** the panel shows the offset, without a control to change or remove it

### Requirement: Control service is local and limited
The control service SHALL accept requests only from the sandbox demo app origins (`customer-a.localhost`, `customer-b.localhost`) and from the CLI. It MUST NOT have access to the Docker socket.

#### Scenario: Request from another origin
- **WHEN** a page on another origin sends a request to the control service
- **THEN** the browser blocks it because the control service does not allow that origin
