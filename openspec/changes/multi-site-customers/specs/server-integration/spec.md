# Spec Delta

## MODIFIED Requirements

### Requirement: Local JWT validation
The server integration SHALL validate bearer access tokens locally using the license server's JWKS, checking signature, `iss`, `aud` (the customer's own audience), `srv` (this customer server's UUID), `exp` and `nbf` with at most 30 seconds of clock-skew leeway. It SHALL also accept offline access tokens signed with its own key (`iss` = this customer server). It SHALL persist the JWKS to disk so validation keeps working after a restart while the license server is unreachable.

#### Scenario: Offline token accepted
- **WHEN** a request carries a valid offline access token issued by this customer server
- **THEN** the request proceeds, and the handler can see `amr: ["offline"]`

#### Scenario: Valid token
- **WHEN** a request carries a valid access token issued for this customer
- **THEN** the request proceeds and the handler can read `sub`, `sid`, `customer_id`, `license_id` and `scope`

#### Scenario: Token for another customer
- **WHEN** a request carries a token whose `aud` belongs to another customer
- **THEN** the integration responds `401` with `WWW-Authenticate: Bearer error="invalid_token"`

#### Scenario: Token issued at another site of the same customer
- **WHEN** a request at site Y carries a valid access token of the same customer whose `srv` is site X
- **THEN** the integration responds `401` with `WWW-Authenticate: Bearer error="invalid_token"`

#### Scenario: Token without `srv`
- **WHEN** a request carries a central access token that has no `srv` claim
- **THEN** the integration responds `401` with `error="invalid_token"`

#### Scenario: Expired token
- **WHEN** a request carries an expired token
- **THEN** the integration responds `401` with `error="invalid_token"`

#### Scenario: Unknown signing key
- **WHEN** a token's `kid` is not in the cached JWKS
- **THEN** the integration re-fetches the JWKS once (rate-limited) before rejecting

### Requirement: Back-channel revocation endpoint
The server integration SHALL provide an endpoint that accepts signed logout tokens from the license server and records the revoked `sid` in a denylist kept for at least the access-token lifetime. It SHALL reject logout tokens whose `srv` is not this customer server's UUID.

#### Scenario: Valid logout token
- **WHEN** the license server POSTs a validly signed logout token for `sid` S1 with `srv` equal to this server's UUID
- **THEN** the endpoint responds `200`, and S1 is added to the denylist

#### Scenario: Forged logout token
- **WHEN** a logout token with an invalid signature or the wrong `aud` is received
- **THEN** the endpoint responds `400` and the denylist is unchanged

#### Scenario: Logout token for another site
- **WHEN** site Y receives a validly signed logout token whose `srv` is site X
- **THEN** the endpoint responds `400` and the denylist is unchanged
