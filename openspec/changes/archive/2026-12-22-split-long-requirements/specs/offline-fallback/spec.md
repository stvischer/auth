# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
