# single-session-enforcement Specification

## Purpose

Enforces one active session per account ("last login wins"): atomic replacement of the older session, announcement of every revocation, and explicit logout.

## Requirements

### Requirement: Last login wins
When an account logs in successfully and the number of active sessions would exceed the license's `max_sessions`, the license server SHALL revoke the oldest active session(s) with reason `superseded` before issuing tokens for the new session.

#### Scenario: Second login with the same credentials
- **WHEN** user U has an active session S1 and someone logs in with U's credentials on another device
- **THEN** S1 is marked revoked with reason `superseded`, S1's refresh token is invalidated, and a new session S2 is created

#### Scenario: Refresh after being superseded
- **WHEN** the client holding S1 tries to refresh its tokens after S2 was created
- **THEN** the server returns `invalid_grant`

### Requirement: Atomic session replacement
Revoking the old session and creating the new one SHALL happen atomically per account, so that concurrent logins never leave more than `max_sessions` active sessions. This SHALL hold under every database the license server supports (see `license-server-storage`), and across several license server instances on one database wherever that database supports several instances.

#### Scenario: Concurrent logins
- **WHEN** two logins for the same account complete at the same time
- **THEN** exactly one session remains active afterwards, and the other is revoked with reason `superseded`

#### Scenario: Concurrent logins on two instances
- **WHEN** two license server instances share one MariaDB, MySQL or PostgreSQL database, and each completes a login for the same account at the same time
- **THEN** exactly one session remains active afterwards, and the other is revoked with reason `superseded`

### Requirement: Revocation is announced
For every session revoked for any reason, the license server SHALL publish a `session.revoked` event containing `sid`, `sub` and `reason`, after the revocation has been committed.

#### Scenario: Event after commit
- **WHEN** session S1 is revoked because of a new login
- **THEN** exactly one `session.revoked` event for S1 is published to the session events channel and to the back-channel delivery queue

### Requirement: Explicit logout
A client SHALL be able to end its own session, and doing so SHALL revoke it with reason `logout`.

#### Scenario: User logs out
- **WHEN** the client calls logout for session S1
- **THEN** S1 is revoked, its refresh token is invalidated, and a `session.revoked` event with reason `logout` is published
