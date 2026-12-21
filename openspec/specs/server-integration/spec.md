# server-integration Specification

## Purpose

The `@stvischer/auth-server` checks on each customer server: local JWT validation, the back-channel revocation endpoint and denylist, rejection of revoked sessions, and configuration-only onboarding with a framework-neutral core.

## Requirements

### Requirement: Local JWT validation
The server integration SHALL validate bearer access tokens locally using the license server's JWKS, checking signature, `iss`, `aud` (the customer's own audience), `exp` and `nbf` with at most 30 seconds of clock-skew leeway. It SHALL also accept offline access tokens signed with its own key (`iss` = this customer server). It SHALL persist the JWKS to disk so validation keeps working after a restart while the license server is unreachable.

#### Scenario: Offline token accepted
- **WHEN** a request carries a valid offline access token issued by this customer server
- **THEN** the request proceeds, and the handler can see `amr: ["offline"]`

#### Scenario: Valid token
- **WHEN** a request carries a valid access token issued for this customer
- **THEN** the request proceeds and the handler can read `sub`, `sid`, `customer_id`, `license_id` and `scope`

#### Scenario: Token for another customer
- **WHEN** a request carries a token whose `aud` belongs to another customer
- **THEN** the integration responds `401` with `WWW-Authenticate: Bearer error="invalid_token"`

#### Scenario: Expired token
- **WHEN** a request carries an expired token
- **THEN** the integration responds `401` with `error="invalid_token"`

#### Scenario: Unknown signing key
- **WHEN** a token's `kid` is not in the cached JWKS
- **THEN** the integration re-fetches the JWKS once (rate-limited) before rejecting

### Requirement: Back-channel revocation endpoint
The server integration SHALL provide an endpoint that accepts signed logout tokens from the license server and records the revoked `sid` in a denylist kept for at least the access-token lifetime.

#### Scenario: Valid logout token
- **WHEN** the license server POSTs a validly signed logout token for `sid` S1
- **THEN** the endpoint responds `200`, and S1 is added to the denylist

#### Scenario: Forged logout token
- **WHEN** a logout token with an invalid signature or the wrong `aud` is received
- **THEN** the endpoint responds `400` and the denylist is unchanged

### Requirement: Revoked sessions are rejected
The server integration SHALL reject requests whose token `sid` is in the denylist, or whose `sub` has a newer offline-login cutoff than the token's session.

#### Scenario: Request from displaced session
- **WHEN** a request carries a valid-looking token whose `sid` has been revoked
- **THEN** the integration responds `401` with `WWW-Authenticate: Bearer error="session_revoked"`

### Requirement: Configuration-only onboarding
A customer web server SHALL be configurable using only the issuer URL, its audience, its client credentials and its server UUID (`SERVER_ID`).

#### Scenario: Minimal setup
- **WHEN** a customer configures the integration with the issuer URL, audience, client credentials and server UUID
- **THEN** it discovers all endpoints and keys through OIDC discovery without further code

#### Scenario: Fallback settings
- **WHEN** a customer configures only the required settings
- **THEN** offline continuation is enabled with default limits, and offline login (and with it the credential store) is disabled until `offlineLogin: true` and an encryption key are configured

### Requirement: Framework-neutral core with adapters
Die Server-Integration MUSS (SHALL) einen framework-neutralen Kern bereitstellen (`verifyRequest`, den Back-Channel-Handler, die Funktion zum Anhängen des WebSockets, die Anmelde- und Token-Endpunkte, die Offline-Endpunkte) und dazu schlanke Adapter für Express, Fastify, Koa und Fetch-API-Handler unter Node, wie in `framework-drivers` festgelegt. Die Adapter DÜRFEN NICHT (SHALL NOT) eigene Auth-Logik enthalten: Jede Prüfung und jede Antwort kommt aus dem Kern.

#### Scenario: Plain Node http server
- **WHEN** ein Kunde das Node-Modul `http` ohne Framework verwendet
- **THEN** lassen sich die Kernfunktionen direkt verwenden, um Routen zu schützen und die Auth-Endpunkte einzuhängen

#### Scenario: Framework-Server
- **WHEN** ein Kunde eines der unterstützten Frameworks verwendet
- **THEN** hängt der passende Adapter die Auth-Endpunkte ein, schützt Routen und hängt den WebSocket an, mit denselben Ergebnissen wie beim Kern mit reinem `http`
