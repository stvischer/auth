## ADDED Requirements

### Requirement: Demo app served by each customer server
Each sandbox customer server SHALL serve a demo app at its root URL (`http://customer-a.localhost/`, `http://customer-b.localhost/`). The demo app MUST use `@<scope>/auth-client` from the workspace source for login, requests, refresh and session events, with no build step.

#### Scenario: Open the demo app
- **WHEN** a user opens `http://customer-a.localhost/` in a supported browser
- **THEN** the demo app loads, shows "not logged in", and offers a login button

### Requirement: Session information is visible
The demo app SHALL show: whether a user is logged in, the `sub` and `sid`, the issuer of the current access token (central or the customer server's offline issuer), and a countdown to the access token's expiry that updates every second.

#### Scenario: After login
- **WHEN** `alice@a.test` logs in at customer A
- **THEN** the demo app shows her `sub`, the `sid`, the central issuer and an expiry countdown

#### Scenario: Token refresh
- **WHEN** the access token is refreshed
- **THEN** the countdown restarts from the new expiry, and the `sid` stays the same

### Requirement: Mode, connection and tab role are visible
The demo app SHALL show the customer server's mode (`online`/`offline`), the session WebSocket state (`connecting`/`open`/`closed`), and the tab's role (`leader`, `follower` or `single-tab`). These values MUST update from the client library's events and state, without a page reload.

#### Scenario: Customer server goes offline
- **WHEN** customer A switches to offline mode
- **THEN** the mode shows `offline` and a "limited mode" banner appears, without a page reload

#### Scenario: Two tabs
- **WHEN** a logged-in user opens a second tab of the demo app
- **THEN** the new tab starts logged in without a redirect, one tab shows `leader` and the other shows `follower`

#### Scenario: Leader tab closes
- **WHEN** the leader tab is closed
- **THEN** the remaining tab shows `leader` within 5 seconds

### Requirement: Event log
The demo app SHALL show a live log of every event the client library's event bus emits, with the time, the event name and its payload, newest first. The log MUST have a clear button.

#### Scenario: Forced logout appears in the log
- **WHEN** a session is displaced by a login elsewhere
- **THEN** the log shows exactly one `forcedLogout` entry with `reason: "superseded"` and the old `sid`

### Requirement: Forced logout and re-auth are shown to the user
On `forcedLogout` the demo app SHALL show a dialog that names the reason. On `reauthRequired` it SHALL show a prompt to log in again.

#### Scenario: Displaced in another browser
- **WHEN** `alice@a.test` is logged in in browser 1 and then logs in in browser 2
- **THEN** browser 1 shows the dialog "You were logged out because your account signed in somewhere else" within 2 seconds, and browser 2 stays logged in

#### Scenario: Re-auth after recovery
- **WHEN** a user who logged in offline is still using the app after the license server becomes reachable again and the re-auth grace time has passed
- **THEN** the demo app shows the prompt to log in again

### Requirement: Protected demo API
Each sandbox customer server SHALL protect `GET /api/whoami` and `GET /api/slow?ms=<n>` with `@<scope>/auth-server`. `whoami` MUST return the token's `sub`, `sid`, `iss`, `amr`, expiry, and the name of the customer server instance that answered. `slow` MUST wait `n` milliseconds (at most 30000) before answering. The demo app SHALL have buttons for both calls and show the HTTP status and body of the response.

#### Scenario: Call whoami while logged in
- **WHEN** a logged-in user clicks "Call /api/whoami"
- **THEN** the demo app shows status 200 and the token details

#### Scenario: Revoked session calls the API
- **WHEN** the WebSocket is blocked, the session is displaced, and the user clicks "Call /api/whoami"
- **THEN** the call fails, the demo app shows the `forcedLogout` dialog, and the response status shown is 401 with `session_revoked`

#### Scenario: In-flight request on forced logout
- **WHEN** a `slow` call with 10000 ms is running and the session is displaced
- **THEN** the call is rejected without waiting for the response, and the log shows `forcedLogout`

### Requirement: Login and logout actions
The demo app SHALL offer login, logout and "open new tab" actions. Login MUST go through the customer server's login form, which relays the credentials to the license server when online and checks the customer server's stored credentials when offline.

#### Scenario: Log in while offline at customer A
- **WHEN** customer A is offline with a valid lease, and a user who has logged in online at customer A before clicks login
- **THEN** the user sees customer A's login form, and after login the issuer shown is customer A's offline issuer

#### Scenario: Log in while offline at customer B
- **WHEN** customer B is offline (`offlineLogin` disabled) and a user clicks login
- **THEN** the demo app shows the "central login unavailable" error

#### Scenario: Logout in one tab
- **WHEN** a user with three open tabs clicks logout in one of them
- **THEN** all three tabs show "not logged in" and each tab's log shows one `loggedOut` entry
