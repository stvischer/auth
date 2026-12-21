# Spec Delta

## Purpose

Lets one customer run several separate sites (customer servers with their own UUIDs, hosts and outages) while keeping each session bound to the site that created it and keeping single-session enforcement correct across sites.

## ADDED Requirements

### Requirement: A site is a server UUID
Each server UUID of a customer SHALL be treated as one site. Instances that share a UUID SHALL form one site. Every session SHALL record the site that relayed its login, and that site SHALL NOT change for the session's lifetime.

#### Scenario: Session records its site
- **WHEN** alice logs in through the site with UUID X
- **THEN** the license server records X as her session's site, and her access tokens carry `srv` = X

#### Scenario: Two instances, one site
- **WHEN** two instances of a customer server share UUID X and alice logs in through either of them
- **THEN** her session belongs to site X and is accepted by both instances

### Requirement: Back-channel logout URI per site
An operator SHALL be able to set a back-channel logout URI for each site through the seeding CLI and the seed file. A customer server SHALL NOT be able to set or change the URI itself. A site without its own URI SHALL use the customer's client-level URI.

#### Scenario: Operator sets the URI of a site
- **WHEN** an operator runs `server set-backchannel X https://east.example/auth/backchannel-logout`
- **THEN** later logout tokens for sessions of site X go to that URI

#### Scenario: Pre-registering a site
- **WHEN** an operator runs `server add X --customer A --backchannel <url>` before site X has ever contacted the license server
- **THEN** site X is registered for customer A with that URI, and its first contact does not register it again

#### Scenario: Fallback to the client-level URI
- **WHEN** site X has no URI of its own and the customer's client has a back-channel URI
- **THEN** logout tokens for sessions of site X go to the client-level URI

### Requirement: Alert on a site without a back-channel URI
The license server SHALL raise a `backchannel_uri_missing` alert when a site makes first contact and neither the site nor its customer's client has a back-channel URI. The alert SHALL name the customer and the UUID.

#### Scenario: New site with no URI
- **WHEN** site Y of customer A makes first contact, Y has no URI, and customer A's client has none
- **THEN** the license server registers Y, raises `backchannel_uri_missing` for customer A and UUID Y, and still serves the request

### Requirement: Revocations are delivered to the session's site
When a session is revoked, the license server SHALL deliver the logout token only to the back-channel URI of that session's site. The logout token SHALL carry the site's UUID in `srv`. Delivery SHALL be retried until it succeeds, including after the site was offline.

#### Scenario: Displacement across sites
- **WHEN** alice has a session at site X, both sites X and Y of her customer are online, and she logs in at site Y
- **THEN** the logout token for the old session is delivered to site X's URI with `srv` = X, and her browser at X receives `forcedLogout('superseded')`

#### Scenario: Losing site is offline
- **WHEN** a session of site X is revoked while site X is unreachable
- **THEN** the logout token stays queued and is delivered once site X answers again

### Requirement: Refresh only through the session's site
The license server SHALL refuse a refresh whose `X-Server-Id` differs from the site of the session that the refresh token belongs to. It SHALL answer `invalid_grant` and SHALL NOT revoke the session.

#### Scenario: Refresh token relayed by another site
- **WHEN** site Y relays a refresh token that belongs to a session of site X
- **THEN** the license server answers `invalid_grant`, issues no tokens, and the session at site X stays active

### Requirement: Single session across sites
Online, an account SHALL have at most `max_sessions` active sessions across all sites of its customer. While sites cannot reach the license server, each site SHALL enforce the limit for its own logins only. When a site reconnects, the license server SHALL reduce the account's sessions across all sites to the limit, keeping the newest logins.

#### Scenario: Two sites offline, alice logs in at both
- **WHEN** sites X and Z are both offline, alice logs in offline at X at 09:00 and at Z at 09:30, and X reconnects before Z
- **THEN** after both have reconnected, only the session from Z remains active, and the session from X is revoked with reason `superseded` and delivered to X

#### Scenario: Partition with one site still online
- **WHEN** site X is offline, alice logs in offline at X, and later logs in centrally at site Y
- **THEN** both sessions stay active until X reconnects, and then the session at X is revoked with reason `superseded`
