# license-validation Specification

## Purpose

License checks at login and refresh, revocation when a license becomes invalid, the signed license lease and the account sync that customer servers need for offline operation.

## Requirements

### Requirement: License check at login
The license server SHALL issue tokens only if the account belongs to the customer that owns the requesting client and that customer's license is active, not expired and not suspended.

#### Scenario: Valid license
- **WHEN** a user of customer A logs in through customer A's client while A's license is active
- **THEN** login succeeds

#### Scenario: Expired license
- **WHEN** a user logs in while the customer's license has expired
- **THEN** login fails with an error that tells the user the license is not valid, and no session is created

#### Scenario: Wrong customer
- **WHEN** a user of customer A tries to log in through customer B's client
- **THEN** login fails and no tokens are issued

### Requirement: License check at refresh
The license server SHALL re-check the license on every refresh token exchange.

#### Scenario: License suspended during a session
- **WHEN** a client refreshes tokens after its customer's license was suspended
- **THEN** the server returns `invalid_grant` and revokes the session

### Requirement: License invalidation revokes sessions
When a license becomes invalid, the license server SHALL revoke all sessions bound to it and emit `session.revoked` events with reason `license_invalid`.

#### Scenario: Operator suspends a license
- **WHEN** an operator suspends customer A's license
- **THEN** every active session of customer A is revoked and each affected client receives a `session.revoked` event with reason `license_invalid`

### Requirement: License lease issuance
Der Lizenzserver MUSS (SHALL) authentifizierten Kunden-Servern signierte Lizenz-Leases ausstellen. Die Lease MUSS (SHALL) nach der für die Lizenz eingestellten Kulanzzeit ablaufen (Standard 72 Stunden). Eine Lease MUSS (SHALL) den aktuellen `status` und `max_sessions` der Lizenz tragen, die UUID des Servers, für den sie ausgestellt wurde (`srv`), und den Claim `offline_login`. Dieser Claim ist ein Boolean: `true` genau dann, wenn Offline-Anmeldungen für den Kunden eingeschaltet sind.

#### Scenario: Lease for an active license
- **WHEN** der Server von Kunde A mit gültigen Client-Zugangsdaten eine Lease anfordert, während die Lizenz von A aktiv ist
- **THEN** gibt der Lizenzserver eine signierte Lease mit `status: active` zurück, die nach der Kulanzzeit abläuft

#### Scenario: Lease for another customer
- **WHEN** der Server von Kunde A eine Lease für Kunde B anfordert
- **THEN** wird die Anfrage mit `403` abgelehnt

#### Scenario: Lease mit dem Schalter für Offline-Anmeldungen
- **WHEN** der Server von Kunde A eine Lease anfordert und für A Offline-Anmeldungen ausgeschaltet sind
- **THEN** enthält die signierte Lease `offline_login: false`, und nachdem sie für A eingeschaltet wurden, enthält die nächste Lease `offline_login: true`

### Requirement: Account sync for offline login
For customers with `offlineLogin` enabled, the license server SHALL provide an incremental account sync endpoint that returns only the accounts linked to the calling server UUID (see `customer-server-login`), with identifier, disabled flag, claims and `credentials_version`, changed since a given version. It SHALL NOT return password hashes.

#### Scenario: Incremental sync
- **WHEN** server U1 requests `/sync/accounts?since=41` and two accounts linked to U1 changed since version 41
- **THEN** the response contains exactly those two accounts, without password hashes, and the new version number

#### Scenario: Accounts of other servers
- **WHEN** Bob has logged in only through customer A's server U2, and server U1 of customer A requests the sync
- **THEN** Bob is not in U1's response

#### Scenario: Offline login not enabled
- **WHEN** a customer server whose customer has `offlineLogin` disabled requests the account sync
- **THEN** the request is rejected with `403`

### Requirement: Concurrent session limit per license
Each license SHALL define `max_sessions` per account, with a default of 1.

#### Scenario: Default limit
- **WHEN** a license is created without specifying `max_sessions`
- **THEN** its `max_sessions` is 1
