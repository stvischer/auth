# Design

## Context

See `proposal.md` (Why). The relevant current state:

- **License server.** `oauth_clients` is unique per customer and holds the only `backchannel_logout_uri`. `customer_servers` holds N UUIDs per customer and is filled on first contact. `sessions.server_id` records the relaying server. The outbox delivers every logout token to `client.backchannelLogoutUri` (`outbox.js`). `refreshWithChecks` (`oidc/provider.js`) checks that `X-Server-Id` belongs to the customer, but not that it equals `session.serverId`. Journal reconciliation (`sync.js` `offlineEvents`) compares raw journal timestamps only with *central* sessions. `customer_servers.last_drift_ms` is measured on every call (`server-identity.js`) but used only for alerts.
- **auth-server.** Central access tokens already carry `srv` (`provider.js:121`), but `verifyRequest`, `/auth/offline/token` and the back-channel handler never read it. Leases are already checked against `srv` (`lease.js:31`).
- The auth change's D11.4 rests on "every login during an outage goes through this customer server". This design replaces that rule with the per-site guarantee in `specs/customer-sites` ("Single session across sites").

## Goals / Non-Goals

**Goals:**
- A session is usable at exactly one site, and every path that can extend or revoke it is addressed to that site.
- Revocations reach the right site, including a site that was offline when the revocation happened.
- Single-customer, single-site deployments keep working with no configuration change.

**Non-Goals:**
- Cross-site SSO or token portability. If it is wanted later, it needs its own token exchange, not a relaxed `srv` check.
- Multi-instance offline state within one site (open question Q11 of the auth change).
- Clock rollback on a customer server while offline (separate change). Drift rebasing here corrects *honest* skew that the license server has measured. It is no defence against a site lying about its time.
- An admin UI. Sites are managed through the CLI and the seed file only.

## Decisions

### M1: Bind sessions to their site instead of fanning revocations out
Each session belongs to the site that relayed its login. Its tokens are accepted only there, so a revocation has exactly one target: `sessions.server_id`.
- *Alternative: fan-out.* Deliver every logout token to every site of the customer, and keep tokens portable. Rejected. It makes N deliveries per revocation, every site must be reachable for a revocation to be complete, and it keeps a stolen token usable at the site with the weakest uplink. There is no known need for cross-site tokens.

### M2: Enforce `srv` at all four entry points
| Entry point | Component | Check |
| --- | --- | --- |
| API request | auth-server `verifyRequest` | central token `srv` = own `SERVER_ID`. Offline tokens are already site-bound by `iss` |
| Refresh | license server `refreshWithChecks` | `session.server_id` = `X-Server-Id`, else `invalid_grant` without revoking |
| Offline continuation | auth-server `/auth/offline/token` | presented central token `srv` = own `SERVER_ID` |
| Back-channel logout | auth-server back-channel handler | logout token `srv` = own `SERVER_ID` |

A central token **without** `srv` is rejected. Every token this system has issued carries it, so a missing claim means a forged or foreign token.

The wrong-site refresh does **not** revoke the session. It is most likely a misrouted request or a misconfiguration, and revoking would let a request at site Y log a user out at site X. Reuse detection stays as it is.

*Alternative: put the site in `aud`* (one audience per site). Rejected. It changes the customer's audience model, the D13 registration and every existing token, all to achieve what a single claim comparison already does.

### M3: Back-channel URI per site, set only by the operator
- A new nullable column `customer_servers.backchannel_logout_uri`. It is set by the CLI (`server add <uuid> --customer <id> [--backchannel <url>]`, `server set-backchannel <uuid> <url|--clear>`) and by an optional `servers` array per customer in the seed file.
- `server add` pre-registers a UUID. First contact then finds the row and only updates `last_contact_at`. Registration on first use stays, so Q8 of the auth change is unchanged.
- **Resolution happens at delivery time, not when the revocation is queued:** site URI, else client URI, else nothing. An operator who sets the URI after an incident thereby also fixes logout tokens that are already queued.
- With no URI at all, a revocation is recorded and dropped with a metric. It still takes effect through the refresh check and the token TTL. The first contact of such a site raises `backchannel_uri_missing`.
- *Alternative: the server announces its URI* (for example in the lease request). Rejected by decision. Anyone holding the customer's client secret could redirect another site's logout pushes, and site management would depend on what each server reports about itself.

### M4: Outbox rows target a site
Outbox rows gain `server_id`, taken from the revoked session. The logout token gains `srv` = that `server_id`. Delivery retries with the existing backoff, plus two adjustments for sites that may be offline for a long time:
- When a site makes **any** authenticated contact (`X-Server-Id` on any call), the license server retries that site's pending rows at once. Reconnect is exactly when a revocation becomes deliverable.
- For rows whose site has been silent, the "give up" limit is the license's lease grace period instead of a fixed number of attempts. A site cannot run offline longer than that, and after that its sessions die anyway.

Existing rows are migrated by joining on the session. Rows that cannot be resolved fall back to the client-level URI.

### M5: Offline logins become session rows on journal upload
Offline session rows use the existing column `sessions.origin` (`central`|`offline`, default `central`, there since the first schema version), so `sessions` gains no column. When a journal arrives:
1. Each journal `login` is inserted idempotently (key `sid`) as an `offline` session: site = uploading server, `created_at` = rebased time (M6), no grant and no refresh token. `logout` and `revoke` entries close the matching rows.
2. For each affected `sub`, all active sessions of the account at every site, central and offline, are ordered by `created_at`. The newest `max_sessions` are kept and the rest are revoked with `superseded` through the normal revocation path. That path writes outbox rows, which M4 delivers to each losing site.
3. Sessions of the uploading site that were revoked in step 2 are also listed in the upload's response. The site that is reconnecting then learns about them in the same round trip instead of waiting for its back-channel.

Offline session rows end when the site uploads their logout, or when the site reports `reauth_required` for them. In any case they end at `created_at + offlineSessionMaxAge + re-auth grace`, applied lazily whenever the account's sessions are read. Without that cap, a stale offline row could make a later central login look like a second session.

Ordering by `created_at` alone keeps the rule identical to the online one (D5: last login wins). An offline login that loses at reconciliation is treated the same as a central login that was displaced.

*Alternative: keep offline sessions only in `offline_events` and compare across journals at query time.* Rejected. Every later login and reconciliation would have to re-derive the account's live sessions from an event log. With rows, a revocation of an offline session uses the same code as any other revocation.

### M6: Rebase journal timestamps by the measured drift
`effective_at = journal_at − last_drift_ms`, where `last_drift_ms` is the drift that `server-identity` measured on the upload request itself, which is the freshest value. The rebased and the raw time are both stored. Audit keeps the site's own claim, and reconciliation uses the rebased one.
- Drift that changed *during* the outage is not visible. The error is bounded by how far the clock moved while offline, which is acceptable for honest clocks. Deliberate tampering is out of scope (Non-Goals).
- *Alternative: "central always wins" on conflict.* Simpler, but it contradicts "last login wins" and would log out the user who is actually at the keyboard after a short outage.

### M7: Sandbox second site
A `sites` Compose profile adds `customer-a-east` from the same customer-server image, with its own UUID, `.env`, state volume and Toxiproxy uplink (`license`, `backchannel` and `events` paths), and the hostname `customer-a-east.localhost`. Seed file: customer A gets a `servers` array with both UUIDs and their back-channel URIs. The CLI and the control service accept `--site east`, and without it they address customer A's main site as today. Walkthrough tests cover the four sandbox scenarios. The `multi` profile (instances of *one* site) stays separate. The two profiles can be combined.

## Risks / Trade-offs

- [Rollout order: a new auth-server rejects logout tokens without `srv`] → Deploy the license server first. It adds `srv` to logout tokens and enforces the refresh check. Customer servers follow. An old auth-server ignores the unknown claim, so the order is safe.
- [An operator forgets the URI of a new site] → The client-level fallback covers single-URI setups. Otherwise `backchannel_uri_missing` is raised at first contact, and until it is fixed, displacement at that site works through refresh and TTL (≤ access-token TTL), the same bound as a failed back-channel.
- [Cross-site double session during a partition] → Accepted and specified (`customer-sites`: "Single session across sites"). It is bounded by the later site's outage, which is capped by its lease grace. It is visible in the journal and in the existing offline-period alerts.
- [Outbox rows pile up for a long-offline site] → At most one row per revoked session of that site. Rows are retried on contact and dropped after the lease grace (M4).
- [A UUID typo or a moved site turns existing sessions into "wrong site"] → Users on that site get `invalid_token`, refresh fails and they log in again. This already happens today when the credential store is wiped on a `SERVER_ID` change (D13), and the `new_server_uuid` alert makes it visible.
- [Drift is measured once per call and may be noisy] → It is used only to order logins against each other. Ties within the 30 s leeway are resolved in favour of the central session, which is consistent with "the user at the keyboard now".

## Migration Plan

1. **Database migration** (migration 3, "customer sites", for MariaDB, MySQL, PostgreSQL and SQLite): `customer_servers.backchannel_logout_uri` (NULL), `outbox.server_id` (backfilled from the revoked session, else from the `serverId` in the payload, else NULL) with an index for retrying a site's pending rows, and `offline_events.effective_at` (backfilled with `occurred_at`, as there is no drift to apply to old rows). Offline sessions use the existing `sessions.origin`. All columns are additive, and existing behaviour is unchanged while URIs are NULL.
2. **License server release:** site-targeted delivery with client fallback, `srv` in logout tokens, the refresh site check, the new reconciliation, and the CLI and seed commands. Single-site customers behave as before.
3. **Operators:** run `server set-backchannel` for each additional site of multi-site customers, checking `server list`.
4. **auth-server release:** `srv` checks at the three customer-server entry points.

Rollback: auth-server can roll back freely, because it only stops checking. The license server can roll back after step 2 as long as the new columns are left in place. The old code ignores them and falls back to the client URI.
