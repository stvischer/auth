# Spec Delta

## MODIFIED Requirements

### Requirement: Continuation of existing sessions while offline
While in offline mode, the customer server SHALL issue offline access tokens to clients that present a central access token (expired or not) together with a proof signed by the key whose thumbprint is in the token's `ofk` claim. This SHALL only be allowed if the token signature, `aud`, `srv` (this customer server's UUID) and `ofk` proof are valid, the `sid` is not revoked, and `auth_time` is within `offlineSessionMaxAge` (default 12 h). Offline access tokens SHALL be signed with the customer server's own key, carry `amr: ["offline"]` and the same `sub` and `sid`, and live 15 minutes.

#### Scenario: Logged-in user keeps working during an outage
- **WHEN** the license server goes down, and five minutes later the client's central access token expires and the refresh at the customer server fails with `central_unavailable`
- **THEN** the client obtains an offline access token from the customer server, and its API requests keep succeeding

#### Scenario: Stolen expired token without key
- **WHEN** someone presents a valid central access token but a proof signed by a different key
- **THEN** the request is rejected with `401` and no token is issued

#### Scenario: Session too old
- **WHEN** a client presents a central access token whose `auth_time` is more than `offlineSessionMaxAge` ago
- **THEN** the request is rejected with `error="reauth_required"`

#### Scenario: Central token from another site
- **WHEN** offline site Y is presented a central access token with a valid proof whose `srv` is site X
- **THEN** the request is rejected with `401` and `error="invalid_token"`, and no token is issued

### Requirement: Single session while offline
In offline mode, the customer server SHALL enforce the license's `max_sessions` per account for the sessions of its own site. An offline login SHALL revoke the account's older sessions at this site (central or offline) with reason `superseded`, add their `sid`s to the denylist, and push `session.revoked` over the WebSocket. Sessions of the account at other sites SHALL be reduced on reconnect (see Reconciliation after recovery).

#### Scenario: Same credentials used twice during an outage
- **WHEN** user U has an active (continued) session S1, and during the outage someone logs in offline with U's credentials
- **THEN** S1 is revoked, its client receives `session.revoked` with reason `superseded`, and S1's further requests receive `401 session_revoked`

#### Scenario: Session at another site is not touched offline
- **WHEN** site X is offline, user U has an active session at site Y, and U logs in offline at X
- **THEN** site X does not revoke the session at Y, and the session at Y stays active until X reconnects

### Requirement: Reconciliation after recovery
When the customer server returns to online mode, it SHALL upload its offline journal (logins, logouts, revocations, with timestamps) to the license server, tagged with its server UUID. The license server SHALL record each offline login as a session of that site, rebase journal timestamps by the clock drift it last measured for that site, and apply "last login wins" across the account's central and offline sessions at all sites. After recovery the customer server SHALL stop renewing offline tokens. After a configurable grace time (default 10 min), offline sessions SHALL be told that they must log in again.

#### Scenario: Journal upload
- **WHEN** the license server becomes reachable again after an outage with three offline logins
- **THEN** the customer server uploads the three login entries, and the license server records them

#### Scenario: Conflicting sessions after recovery
- **WHEN** the journal shows an offline login for U that is newer than U's still-active central session
- **THEN** the license server revokes the central session, and its client receives `session.revoked` with reason `superseded`

#### Scenario: Offline sessions at two sites
- **WHEN** site X has already uploaded an offline login for U at 09:00, and site Z uploads an offline login for U at 09:30
- **THEN** the license server revokes the session from X with reason `superseded` and delivers the logout token to site X

#### Scenario: Older offline login loses to a recorded one
- **WHEN** site Z has already uploaded an offline login for U at 09:30, and site X uploads an offline login for U at 09:00
- **THEN** the license server revokes the session from X, and X's journal response lists that session as revoked

#### Scenario: Skewed site clock
- **WHEN** site X's clock runs 2 hours ahead, the license server has measured that drift, and X's journal shows an offline login for U at 11:00 site time while U logged in centrally at 10:30 license-server time
- **THEN** the license server treats the offline login as 09:00, revokes the offline session from X, and keeps the central session

#### Scenario: Continued sessions return to central refresh
- **WHEN** a session that was only continued offline (it still holds its central refresh token) sees the mode change back to online
- **THEN** it resumes refreshing at the license server without a new login

#### Scenario: Offline-login sessions re-authenticate
- **WHEN** the grace time after recovery has passed for a session that was created by offline login
- **THEN** the customer server answers its renewal with `reauth_required`, and the client must log in centrally again
