# Proposal

## Why

A customer may run several **separate sites**: customer servers on their own hosts, each with its own server UUID, which can lose their uplink independently. The data model already allows this (`customer_servers` holds N UUIDs per customer, and every session records its `server_id`). But tokens, back-channel delivery and offline reconciliation all behave as if each customer had a single site:

- **Displacement doesn't reach the old site.** The back-channel logout URI belongs to the OAuth client, and there is one client per customer. When alice logs in at site Y, the logout for her session at site X goes to that one URI. If the URI points at Y, then X never denylists the old `sid`, and no `forcedLogout` reaches the browser. The old session keeps working until its access token expires (up to 5 minutes), even though both sites are online.
- **Tokens work at every site of the customer.** Access tokens carry `srv`, but `@stvischer/auth-server` never checks it. Every site shares the customer's audience, so a token issued at X is accepted at Y, and a revocation pushed only to X leaves it usable at Y. The refresh grant checks that `X-Server-Id` names *a* server of the customer, but not the server that holds the session.
- **Offline single session is promised but not delivered.** The design (D11.4) claims that every login during an outage goes through "this customer server". That is false when a customer has two sites. If X and Z are both offline, alice can log in at each of them. On reconnect, reconciliation compares each journal only with *central* sessions, so both offline sessions survive.
- **Reconciliation compares two clocks.** Journal timestamps come from the customer server's clock, and they are compared as-is with license-server timestamps. The drift the license server already measures (`customer_servers.last_drift_ms`) is never applied.

## What Changes

- **Sessions and tokens are bound to their site.** The site that relayed the login is the only one that accepts the session. This is enforced at four entry points: API requests (`srv` of the access token), refresh at the license server (the session's `server_id` must equal `X-Server-Id`), offline continuation (`srv` of the presented central token), and back-channel logout (new `srv` claim in the logout token). A token presented at the wrong site gets `401 invalid_token`. **BREAKING** for any deployment that relied on one token working at two sites of a customer. None is known, and cross-site token use is out of scope by decision.
- **Back-channel URI per site, set by the operator.** `customer_servers` gets a `backchannel_logout_uri`, set through the seeding CLI or seed file (`server add` / `server set-backchannel`), never announced by the customer server itself. The client-level URI stays as a fallback for sites without their own URI, so existing single-site customers need no change. A new UUID with neither URI raises an alert.
- **Revocations go to the session's site.** The outbox gets one delivery row per target site, addressed by the session's `server_id`.
- **Offline sessions are recorded centrally on reconnect.** Offline logins from an uploaded journal become session rows (`origin = offline`, a column `sessions` already has, with their `server_id`). "Last login wins" then runs over all of an account's sessions, central and offline, from every site. The losing session is revoked through the normal outbox, which delivers it to the losing site, either right away or once that site is back online.
- **Journal times are rebased by the measured drift** before they are compared with central timestamps.
- **The guarantee is stated honestly**, replacing D11.4's claim. Online: one session per account across all sites. Offline: one session per account *within a site*. Across sites during a partition: at most one per site, reduced to one when the later site reconnects, bounded by that site's outage and its lease grace.
- **Sandbox: a second site for customer A** with its own UUID, uplink and fault paths, plus walkthrough scenarios for cross-site displacement and a two-site outage.

## Capabilities

### New Capabilities
- `customer-sites`: how a customer's separate sites are registered and told apart. This covers the per-site back-channel URI with its client-level fallback and alert, binding sessions and tokens to their site, delivering revocations to the session's site, and the cross-site single-session guarantee.

### Modified Capabilities
- `server-integration`: local JWT validation also checks `srv`, and the back-channel endpoint rejects logout tokens for another site.
- `offline-fallback`: continuation checks `srv`. Single session while offline is scoped to the site. Reconciliation records offline sessions centrally, compares across sites and rebases journal times by drift.
- `oidc-provider`: customer registration no longer carries the only back-channel URI. It becomes the fallback for sites without their own.
- `sandbox-stack`: the seed data and stack gain a second site for customer A.

These capabilities are defined by the unarchived changes `add-central-auth-single-session` and `test-environment`. `openspec/specs/` is still empty, so **both changes must be archived before this one** can be validated and archived. The deltas here are written against their requirements as they stand today.

## Impact

- **license-server:** a migration (`customer_servers.backchannel_logout_uri`, `outbox.server_id`, `offline_events.effective_at`, for every supported database), outbox targeting by `server_id`, the site check in `refreshWithChecks`, reconciliation in `sync.js` (offline session rows, cross-site comparison, drift rebasing), the `srv` claim in logout tokens, CLI and seed support for site URIs, and the `backchannel_uri_missing` alert.
- **server-integration:** the `srv` check in `verifyRequest`, in `/auth/offline/token` and in the back-channel handler. The journal entries stay the same, because the license server applies the drift.
- **client:** no API change. A token rejected at the wrong site surfaces like any other `invalid_token`.
- **docs/protocol.md:** sections 3 (`srv` is now enforced), 4 (`srv` in the logout token), 7 (wrong-site rejection) and 9 (reconciliation rules).
- **Sandbox:** a new site service for customer A with its own `.env`, volume, Toxiproxy uplink and hostname, a seed entry with its own back-channel URI, CLI `--customer` / `--site` addressing, and walkthrough tests.
- **Operators:** each additional site needs one central step, `server add <uuid> --customer <id> --backchannel <url>`. Until that step is done, displacement at that site relies on the client-level URI, or on the token TTL when there is none.
- **Out of scope:** clock rollback on a customer server while offline (Crack 2, separate change), multi-instance offline state (open question Q11), and cross-site SSO.
