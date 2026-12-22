# offline-fallback Specification

## Purpose

Keeps customers working while the license server is unreachable: server-side outage detection, continuation of running sessions, offline login, single session while offline, and reconciliation after recovery, all bounded by a valid license lease.

## Requirements

### Requirement: Server-side outage detection
The customer server SHALL decide on its own whether the license server is reachable. It SHALL use periodic health checks with a circuit breaker (default: offline after 3 consecutive failures, online after 2 consecutive successes, check every 15 s) and SHALL expose the current mode at `GET /auth/status`. A client SHALL NOT be able to switch the customer server into offline mode.

#### Scenario: License server goes down
- **WHEN** three consecutive health checks against the license server fail
- **THEN** the customer server switches to `offline`, `/auth/status` reports `{"mode":"offline"}`, and connected clients receive a mode notification

#### Scenario: First start without the license server
- **WHEN** the customer server starts for the first time (no lease, no cached JWKS) while the license server is unreachable
- **THEN** creating the integration does not block or fail on discovery, the server starts serving, `/auth/status` reports `offline` once the threshold is reached, and offline operations fail with `license_unavailable` until a lease has been fetched

#### Scenario: Client claims an outage that does not exist
- **WHEN** a client calls `/auth/offline/token` while the customer server is in `online` mode
- **THEN** the request is rejected with `409` and `error="central_available"`

### Requirement: Signed license lease
While online, the customer server SHALL fetch a license lease signed by the license server at least hourly and persist it. The lease contains `customer_id`, `license_id`, `status`, `max_sessions` and an expiry equal to the configured grace period (default 72 h). Offline operation SHALL be permitted only while a validly signed, unexpired lease with `status: active` is present.

#### Scenario: Outage within the grace period
- **WHEN** the license server has been unreachable for 10 hours and the stored lease expires in 62 hours
- **THEN** offline continuation and offline login work

#### Scenario: Lease expired
- **WHEN** the stored lease has expired and the license server is still unreachable
- **THEN** every offline token and login request is rejected with `503` and `error="license_unavailable"`

#### Scenario: Suspended license
- **WHEN** the license server issues a lease with `status: suspended`
- **THEN** the customer server refuses offline operation, even if the license server later becomes unreachable

#### Scenario: Restart while offline
- **WHEN** the customer server restarts while the license server is unreachable
- **THEN** it loads the persisted lease and cached JWKS from disk and continues in offline mode

### Requirement: Continuation of existing sessions while offline
While in offline mode, the customer server SHALL issue offline access tokens to clients that present a central access token (expired or not) together with a proof signed by the key whose thumbprint is in the token's `ofk` claim. This SHALL only be allowed if the token signature, `aud` and `ofk` proof are valid, the `sid` is not revoked, and `auth_time` is within `offlineSessionMaxAge` (default 12 h).

#### Scenario: Logged-in user keeps working during an outage
- **WHEN** the license server goes down, and five minutes later the client's central access token expires and the refresh at the customer server fails with `central_unavailable`
- **THEN** the client obtains an offline access token from the customer server, and its API requests keep succeeding

#### Scenario: Stolen expired token without key
- **WHEN** someone presents a valid central access token but a proof signed by a different key
- **THEN** the request is rejected with `401` and no token is issued

#### Scenario: Session too old
- **WHEN** a client presents a central access token whose `auth_time` is more than `offlineSessionMaxAge` ago
- **THEN** the request is rejected with `error="reauth_required"`

### Requirement: Offline login
When `offlineLogin` is enabled for the customer, the customer server SHALL, in offline mode, check the credentials submitted on its login form (`/auth/authorize`) against its local credential store and issue offline tokens at `/auth/token`. Only users stored at an earlier online login at this customer server (see `customer-server-login`) SHALL be able to log in offline.

#### Scenario: Login during an outage
- **WHEN** the license server is unreachable, `offlineLogin` is enabled, and a user who has logged in online at this customer server before enters correct credentials
- **THEN** the user receives an offline access token and can use the application

#### Scenario: User never logged in at this server
- **WHEN** the license server is unreachable and a user with a valid central account who has never logged in at this customer server tries to log in
- **THEN** the login fails with an error saying that the first login needs the license server

#### Scenario: Disabled account
- **WHEN** an account was disabled centrally before the last sync, and the user tries to log in offline
- **THEN** the login fails

#### Scenario: Password changed centrally
- **WHEN** a stored user's password was changed centrally before the last sync, and the user tries to log in offline with the old or the new password
- **THEN** the login fails, until the user has logged in online at this customer server again

#### Scenario: Offline login disabled
- **WHEN** `offlineLogin` is disabled and a user tries to log in during an outage
- **THEN** the login fails with `central_login_unavailable`, and existing sessions continue through offline continuation

#### Scenario: Switching offline login off
- **WHEN** a customer changes `offlineLogin` from enabled to disabled
- **THEN** the customer server deletes all stored password hashes

### Requirement: Single session while offline
In offline mode, the customer server SHALL enforce the license's `max_sessions` per account itself. An offline login SHALL revoke the account's older sessions (central or offline) with reason `superseded`, add their `sid`s to the denylist, and push `session.revoked` over the WebSocket.

#### Scenario: Same credentials used twice during an outage
- **WHEN** user U has an active (continued) session S1, and during the outage someone logs in offline with U's credentials
- **THEN** S1 is revoked, its client receives `session.revoked` with reason `superseded`, and S1's further requests receive `401 session_revoked`

### Requirement: Reconciliation after recovery
When the customer server returns to online mode, it SHALL upload its offline journal (logins, logouts, revocations, with timestamps) to the license server, tagged with its server UUID. The license server SHALL apply "last login wins" across central and offline sessions of the same account. After recovery the customer server SHALL stop renewing offline tokens. After a configurable grace time (default 10 min), offline sessions SHALL be told that they must log in again.

#### Scenario: Journal upload
- **WHEN** the license server becomes reachable again after an outage with three offline logins
- **THEN** the customer server uploads the three login entries, and the license server records them

#### Scenario: Conflicting sessions after recovery
- **WHEN** the journal shows an offline login for U that is newer than U's still-active central session
- **THEN** the license server revokes the central session, and its client receives `session.revoked` with reason `superseded`

#### Scenario: Continued sessions return to central refresh
- **WHEN** a session that was only continued offline (it still holds its central refresh token) sees the mode change back to online
- **THEN** it resumes refreshing at the license server without a new login

#### Scenario: Offline-login sessions re-authenticate
- **WHEN** the grace time after recovery has passed for a session that was created by offline login
- **THEN** the customer server answers its renewal with `reauth_required`, and the client must log in centrally again

### Requirement: Wirksamer Schalter für Offline-Anmeldungen
Offline-Anmeldungen MÜSSEN (SHALL) nur wirksam eingeschaltet sein, wenn die Option `offlineLogin` des Kunden-Servers an ist und der zentrale Schalter des Kunden beim Lizenzserver nicht aus ist. Nur dann gilt ein Kunde im Sinne der Anforderung „Offline login“ als für Offline-Anmeldungen eingeschaltet. `/auth/status` MUSS (SHALL) den zentralen Schalter und den wirksamen Zustand getrennt melden.

#### Scenario: Lokal an, zentral aus
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, die gültige Lease `offline_login: false` enthält und ein Benutzer sich während eines Ausfalls anmelden will
- **THEN** scheitert die Anmeldung mit `central_login_unavailable`, und bestehende Sitzungen laufen über die Offline-Fortsetzung weiter

#### Scenario: Beide an
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat, die gültige Lease `offline_login: true` enthält und ein gespeicherter Benutzer sich während eines Ausfalls mit korrekten Zugangsdaten anmeldet
- **THEN** erhält er ein Offline-Access-Token

#### Scenario: Status zeigt beide Schalter
- **WHEN** der Kunden-Server `offlineLogin: true` gesetzt hat und der zentrale Schalter aus ist
- **THEN** meldet `/auth/status` den zentralen Schalter als aus und Offline-Anmeldungen als nicht wirksam

### Requirement: Quellen des zentralen Schalters
Den zentralen Schalter MUSS (SHALL) der Kunden-Server aus dem jeweils neuesten dieser Signale übernehmen: dem Claim `offline_login` einer gültigen Lease, dem Feld `offline_login` der Antwort einer weitergeleiteten Anmeldung, und einer Ablehnung des Account-Syncs mit `403 offline_login_disabled`, die als aus zählt. Ohne jedes Signal MUSS (SHALL) er den Schalter als unbekannt behandeln und nur seiner Option folgen. Der Schalter MUSS (SHALL) einen Neustart überdauern.

#### Scenario: Lease ohne den Claim
- **WHEN** die gültige Lease keinen Claim `offline_login` enthält, etwa von einem älteren Lizenzserver, und der Account-Sync mit `403 offline_login_disabled` abgelehnt wird
- **THEN** behandelt der Kunden-Server den zentralen Schalter als aus

#### Scenario: Neustart während eines Ausfalls
- **WHEN** der zentrale Schalter zuletzt als aus bekannt war und der Kunden-Server während eines Ausfalls neu startet
- **THEN** bleiben Offline-Anmeldungen nicht wirksam

#### Scenario: Zentral wieder eingeschaltet
- **WHEN** der zentrale Schalter von aus auf an wechselt und sich ein Benutzer danach online anmeldet
- **THEN** wird der Benutzer wieder gespeichert und kann sich bei einem späteren Ausfall offline anmelden

### Requirement: Zentrales Ausschalten leert den Passwortspeicher
Erfährt der Kunden-Server, dass der zentrale Schalter aus ist, während seine Option `offlineLogin` an ist, MUSS (SHALL) er alle gespeicherten Passwort-Hashes löschen und den Widerspruch einmal im Log melden. Das MUSS (SHALL) spätestens beim nächsten Lease-Abruf oder Account-Sync nach dem Umschalten geschehen.

#### Scenario: Zentral ausgeschaltet im laufenden Betrieb
- **WHEN** Offline-Anmeldungen wirksam eingeschaltet sind, Benutzer gespeichert sind und der Kunde beim Lizenzserver auf `offlineLogin` aus gestellt wird
- **THEN** ist der Passwortspeicher nach dem nächsten Lease-Abruf leer, und der Widerspruch steht genau einmal im Log

#### Scenario: Gespeicherter Benutzer nach dem Ausschalten
- **WHEN** der Passwortspeicher wegen des zentralen Schalters geleert wurde und ein früher gespeicherter Benutzer sich während eines Ausfalls anmelden will
- **THEN** scheitert die Anmeldung mit `central_login_unavailable`

### Requirement: Offline access tokens
Offline access tokens SHALL be signed with the customer server's own key, carry `amr: ["offline"]` and the same `sub` and `sid`, and live 15 minutes.

#### Scenario: Token issued for a continued session
- **WHEN** a client continues its session while offline and receives an offline access token
- **THEN** the token is issued by the customer server, carries `amr: ["offline"]` and the `sub` and `sid` of the central token, and expires at most 15 minutes after it was issued

### Requirement: Stored users follow central account changes
While online, the customer server SHALL sync the stored users' status from the license server and SHALL delete a user's stored hash when the account is disabled or its `credentials_version` changes.

#### Scenario: Account disabled while online
- **WHEN** Alice's account is disabled centrally while customer A is online
- **THEN** after customer A's next account sync, Alice's stored hash is deleted and the removal is logged

### Requirement: Offline login switched off
When `offlineLogin` is disabled, the customer server SHALL store no password hashes, and offline login requests SHALL fail with `error="central_login_unavailable"`.

#### Scenario: Stored user while offline login is off
- **WHEN** `offlineLogin` is disabled, the license server is unreachable, and a user who has logged in online before submits correct credentials
- **THEN** the login fails with `central_login_unavailable`, and no password hash for that user exists on the customer server
