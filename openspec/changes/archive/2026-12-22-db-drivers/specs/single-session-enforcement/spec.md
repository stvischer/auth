# Spec Delta

## MODIFIED Requirements

### Requirement: Atomic session replacement
Revoking the old session and creating the new one SHALL happen atomically per account, so that concurrent logins never leave more than `max_sessions` active sessions. This SHALL hold under every database the license server supports (see `license-server-storage`), and across several license server instances on one database wherever that database supports several instances.

#### Scenario: Concurrent logins
- **WHEN** two logins for the same account complete at the same time
- **THEN** exactly one session remains active afterwards, and the other is revoked with reason `superseded`

#### Scenario: Concurrent logins on two instances
- **WHEN** two license server instances share one MariaDB, MySQL or PostgreSQL database, and each completes a login for the same account at the same time
- **THEN** exactly one session remains active afterwards, and the other is revoked with reason `superseded`
