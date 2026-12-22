# Spec Delta

## MODIFIED Requirements

### Requirement: Login form on the customer server
The customer server SHALL serve the login for its users: `GET /auth/authorize` with PKCE (`S256`), `state` and a `redirect_uri` on the customer server's own origin (or in its configured list of extra redirect URIs) shows a login form, and `POST /auth/token` exchanges the resulting one-time authorization code for tokens with the matching `code_verifier`. The same endpoints SHALL be used in online and offline mode.

#### Scenario: Login while online
- **WHEN** the license server is reachable and a user submits correct credentials on the customer server's login form
- **THEN** the browser is redirected to the `redirect_uri` with a code, and exchanging the code with the `code_verifier` returns an access token, refresh token and ID token issued by the license server

#### Scenario: Missing PKCE
- **WHEN** an authorization request has no `code_challenge`
- **THEN** the customer server answers with `invalid_request` and shows no form

#### Scenario: Unregistered redirect URI
- **WHEN** an authorization request uses a `redirect_uri` on another origin that is not in the customer server's configured list
- **THEN** the customer server does not redirect and shows an error

#### Scenario: Code used twice
- **WHEN** an authorization code is exchanged a second time
- **THEN** the customer server answers `invalid_grant`

#### Scenario: Wrong password
- **WHEN** a user submits a wrong password while the license server is reachable
- **THEN** the form shows an error, no code is issued, and nothing is stored for that user

### Requirement: Credentials stored at first login
When `offlineLogin` is enabled and a relay login succeeds, the customer server SHALL store the user in its local credential store: an argon2id hash of the password computed on the customer server, `sub`, claims and the account's `credentials_version`. The first successful login SHALL create the record, and every later online login SHALL refresh it. When `offlineLogin` is disabled, the customer server SHALL store no credentials.

#### Scenario: First login stores the user
- **WHEN** Alice logs in online at customer A for the first time and `offlineLogin` is enabled
- **THEN** customer A's credential store contains Alice's `sub`, claims and an encrypted argon2id hash, and no plaintext password is found in the store, the state directory or the logs

#### Scenario: Same password, different hashes
- **WHEN** Alice and Bob both log in online at customer A with the same password
- **THEN** their stored salts and encrypted hashes differ

#### Scenario: Hash bound to the server UUID
- **WHEN** Alice's stored record is checked by a customer server configured with a different server UUID
- **THEN** her password does not verify

#### Scenario: Database read without the store key
- **WHEN** someone reads the credential database file without the store key
- **THEN** it contains no plaintext passwords and no readable password hashes

#### Scenario: Record moved to another user
- **WHEN** Alice's encrypted hash is copied into Bob's record
- **THEN** decryption fails, and Bob can't log in offline with Alice's password

#### Scenario: Server UUID changed
- **WHEN** customer A restarts with a different `SERVER_ID`
- **THEN** its credential store is wiped, a warning is logged, and offline login needs one online login per user again

#### Scenario: Offline login disabled
- **WHEN** Carol logs in online at customer B, where `offlineLogin` is disabled
- **THEN** customer B's credential store stays empty

#### Scenario: Login after a central password change
- **WHEN** Alice's password was changed centrally and she logs in online at customer A with the new password
- **THEN** customer A replaces her stored hash with a hash of the new password

## ADDED Requirements

### Requirement: Authorization codes are single-use and short-lived
Authorization codes SHALL be single-use and expire after 60 seconds.

#### Scenario: Code exchanged too late
- **WHEN** a client exchanges an authorization code more than 60 seconds after it was issued
- **THEN** the customer server answers `invalid_grant` and issues no tokens

### Requirement: Login attempts are rate-limited
Login attempts SHALL be rate-limited per account and per IP address.

#### Scenario: Too many attempts for one account
- **WHEN** more login attempts for the same account are submitted on the login form than the per-account limit allows within its window
- **THEN** the form is shown again with status `429` and a message to wait, and the credentials are not checked

### Requirement: Password hash salt
The hash salt SHALL be a fresh random 16-byte value per password followed by the first 8 bytes of the server UUID; only the random part SHALL be stored.

#### Scenario: Stored salt
- **WHEN** Alice's record is stored after an online login
- **THEN** its salt is 16 random bytes and does not contain the bytes taken from the server UUID

### Requirement: Credential hashes are encrypted at rest
Each hash SHALL be stored encrypted with AES-256-GCM under a key derived from the configured store key, with a fresh nonce per record and the server UUID and `sub` as additional authenticated data.

#### Scenario: Fresh nonce per record
- **WHEN** Alice logs in online twice and her record is refreshed
- **THEN** the two stored records use different nonces and different ciphertexts

### Requirement: No plaintext or reversible passwords
Passwords SHALL NOT be stored in a reversible form. The plaintext password SHALL NOT be written to disk or to logs.

#### Scenario: Failed login leaves no password behind
- **WHEN** a user submits a password on the login form, whether the login succeeds or fails
- **THEN** the password appears neither in the state directory nor in the logs

### Requirement: Credential store tied to the server UUID
When the configured server UUID differs from the one the store was created with, the customer server SHALL wipe the credential store at start.

#### Scenario: Restart with the same server UUID
- **WHEN** customer A restarts with the same `SERVER_ID`
- **THEN** its credential store is kept, and stored users can log in offline without logging in online again
