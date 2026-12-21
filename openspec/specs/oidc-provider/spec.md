# oidc-provider Specification

## Purpose

The license server as OAuth 2.0 / OpenID Provider: discovery and keys, JWT access tokens, refresh token rotation, and per-customer client registration limited to the password relay grant.

## Requirements

### Requirement: OIDC discovery and key publication
The license server SHALL publish an OpenID Provider configuration at `/.well-known/openid-configuration` and its public signing keys at the advertised `jwks_uri`.

#### Scenario: Discovery document is available
- **WHEN** a client requests `/.well-known/openid-configuration`
- **THEN** the server returns JSON containing `issuer`, `authorization_endpoint`, `token_endpoint`, `jwks_uri`, `userinfo_endpoint`, `revocation_endpoint`, `backchannel_logout_supported: true` and the WebSocket session events endpoint

#### Scenario: Key rotation keeps old tokens valid
- **WHEN** a new signing key is activated
- **THEN** the JWKS contains both the new key and the previous key until all tokens signed with the previous key have expired

### Requirement: Customer clients log in only through the relay grant
Customer clients SHALL be registered as confidential clients whose only grant types are the password relay grant and `refresh_token` (see `customer-server-login`). The license server SHALL reject authorization requests and other grant types from customer clients.

#### Scenario: Customer client tries the authorization endpoint
- **WHEN** a browser is sent to the license server's `authorization_endpoint` with customer A's `client_id`
- **THEN** the license server shows an error and does not show its login page

#### Scenario: Refresh through the customer server
- **WHEN** customer A's server relays a refresh with valid client credentials, `X-Server-Id` and a current refresh token
- **THEN** the license server returns a new access token and a new refresh token

#### Scenario: Refresh token without client credentials
- **WHEN** someone presents customer A's refresh token at the token endpoint without customer A's client credentials
- **THEN** the license server answers `invalid_client`, and the refresh token is not rotated

### Requirement: JWT access tokens
The license server SHALL issue access tokens as signed JWTs containing `iss`, `sub`, `aud`, `exp`, `iat`, `sid`, `customer_id`, `license_id`, `scope`, `auth_time`, `srv` (the UUID of the customer server the login came through) and `ofk`, with a configurable lifetime defaulting to 5 minutes.

#### Scenario: Access token content
- **WHEN** tokens are issued for a user of customer A
- **THEN** the access token's `aud` equals customer A's resource identifier, `sid` equals the identifier of the new session, and `srv` equals the UUID of the customer server that relayed the login

### Requirement: Refresh token rotation
The license server SHALL rotate refresh tokens on every use and SHALL revoke the whole session when a rotated refresh token is reused.

#### Scenario: Normal refresh
- **WHEN** a client presents a valid current refresh token
- **THEN** the server returns a new access token and a new refresh token, and invalidates the old refresh token

#### Scenario: Refresh token reuse
- **WHEN** a client presents a refresh token that was already rotated
- **THEN** the server returns `invalid_grant` and revokes the session

### Requirement: Per-customer client registration
Each customer SHALL be registered with a `client_id`, client credentials, a resource identifier (audience) and a `backchannel_logout_uri`. Its customer servers are told apart by their server UUIDs (see `customer-server-login`), not by separate registrations.

#### Scenario: Registering a customer
- **WHEN** an operator registers a customer through the seeding CLI
- **THEN** any customer server with that customer's client credentials and a UUID can relay logins, and tokens issued for it carry that customer's audience
