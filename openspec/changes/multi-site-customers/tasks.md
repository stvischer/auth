# Tasks

## 1. Prerequisite: base specs in place

- [x] 1.1 Archive `add-central-auth-single-session` and `customer-server` so that `openspec/specs/` holds `server-integration`, `offline-fallback` and `oidc-provider`; verify with `openspec list --specs` (done 2026-12-21)
- [ ] 1.2 Finish `test-environment` 9.1–9.4 and archive it, so that `openspec/specs/sandbox-stack` exists before this change's ADDED sandbox requirement is archived; verify with `openspec list --specs`
- [ ] 1.3 Re-check this change's MODIFIED deltas against the main spec texts (headers and unchanged scenarios must match exactly); verify `openspec validate multi-site-customers` passes. Under `--strict`, only the long-description warnings inherited from the existing `offline-fallback` requirements may remain

## 2. License server: schema and site registration

- [x] 2.1 Add the migration for every supported database: `customer_servers.backchannel_logout_uri` (NULL), `outbox.server_id` (backfilled from the session), `offline_events.effective_at` (design M3, M4, M6); offline sessions reuse the existing `sessions.origin` instead of a new `sessions.kind` (M5). Verify migrate-up on an existing test database keeps all rows (`test/migration-3.test.js` on MariaDB, MySQL, PostgreSQL and SQLite) and the license server suite passes
- [ ] 2.2 Add the CLI commands `server add <uuid> --customer <id> [--backchannel <url>]` and `server set-backchannel <uuid> <url|--clear>`, show the URI in `server list`, and accept a `servers` array per customer in seed files; verify with new cases in `cli.test.js` (pre-registered UUID keeps its URI on first contact, `https` or `*.localhost` only)
- [ ] 2.3 Raise `backchannel_uri_missing` on first contact when neither the site nor the client has a URI; verify with a case in `relay-and-servers.test.js`
- [ ] 2.4 Document the site commands and the `servers` seed field in `packages/license-server/README.md` and in the root README's onboarding steps; verify that the documented commands run against the test database

## 3. License server: site-bound sessions and delivery

- [ ] 3.1 Add `srv` to logout tokens and write `server_id` on every outbox row; resolve the URI at delivery time (site → client → none, with a `backchannel_no_uri_total` metric) (M3, M4); verify in `sync-and-backchannel.test.js`: a session of site X is delivered to X's URI, a site without a URI falls back to the client URI, and setting a URI later redirects a queued row
- [ ] 3.2 Retry a site's pending outbox rows immediately on any authenticated contact from that site, and give up after the license's lease grace instead of a fixed attempt count (M4); verify with a test that cuts site X, revokes, restores, and sees delivery on X's next call
- [ ] 3.3 Refuse refreshes whose `X-Server-Id` differs from the session's site with `invalid_grant` and no revocation (M2); verify in `oidc-provider.test.js` that the session at X stays active afterwards
- [ ] 3.4 Update `docs/protocol.md` section 4 (logout token `srv`) and the refresh rules in section 2, and extend `test/contract/protocol.test.js` with the `srv` claim in logout tokens; verify `npm run test:contract`

## 4. License server: cross-site reconciliation

- [ ] 4.1 Rebase journal timestamps by the drift measured on the upload request and store both raw and effective time (M6); verify with a unit test using a +2 h drift
- [ ] 4.2 Record journal logins as `offline` session rows (idempotent by `sid`), and close them on journal `logout`/`revoke` and lazily after `offlineSessionMaxAge` + re-auth grace (M5); verify re-uploading the same journal creates no duplicates
- [ ] 4.3 Replace the per-journal comparison with "keep the newest `max_sessions` across all sites, central and offline", revoking the rest through the normal revocation path and listing the uploading site's own losers in the response (M5); verify the `offline-fallback` scenarios "Offline sessions at two sites", "Older offline login loses to a recorded one" and "Skewed site clock" in `sync-and-backchannel.test.js`
- [ ] 4.4 Update `docs/protocol.md` section 9 (reconciliation rules, drift, response contents); verify the examples there match the test fixtures

## 5. auth-server: enforce `srv`

- [ ] 5.1 Check `srv` against `SERVER_ID` in `verifyRequest` for central tokens and reject a missing claim with `401 invalid_token` (M2); verify with tests for "Token issued at another site of the same customer" and "Token without `srv`"
- [ ] 5.2 Check `srv` of the presented central token in `/auth/offline/token`; verify with a test for "Central token from another site"
- [ ] 5.3 Reject logout tokens whose `srv` is not `SERVER_ID` with `400`, leaving the denylist unchanged; verify with a test for "Logout token for another site"
- [ ] 5.4 Update `docs/protocol.md` sections 3 and 7 and `packages/server-integration/README.md` (site binding, wrong-site error); verify `npm test --workspace packages/server-integration` and `npm run typecheck`

## 6. Sandbox: second site for customer A

- [ ] 6.1 Add `sandbox/customers/customer-a-east.env` (own UUID), the `customer-a-east` service, its state volume and Toxiproxy uplink under a `sites` Compose profile, and the `customer-a-east.localhost` route in Caddy (M7); verify `npm run sandbox -- up --profile sites` reports both A sites healthy and `whoami` shows a different `srv` at each
- [ ] 6.2 Add customer A's `servers` array (both UUIDs, both back-channel URIs) to `sandbox/seeds/ruefa.json`; verify after `sandbox reset` that `license-server server list` shows both sites with their URIs
- [ ] 6.3 Add `--site east` to the CLI fault and status commands and to the control service; verify `fault license cut --customer a --site east` takes only `customer-a-east` offline
- [ ] 6.4 Add walkthrough tests for the four `sandbox-stack` scenarios of this change, skipped unless the stack runs with `sites`; verify `npm run sandbox:walkthrough` passes with `--profile sites`
- [ ] 6.5 Document the `sites` profile, the second site and its walkthroughs in `sandbox/README.md`; verify that the README walkthrough reproduces the two-site outage by hand

## 7. Integration check

- [ ] 7.1 Run `npm run test:all` and the full sandbox walkthrough with `--profile sites` and with `--profile sites,multi`, and confirm that single-site customer B behaves exactly as before (displacement, back-channel, outage)

## Workflow follow-up

- Remove D11.4's "every login during an outage goes through this customer server" from the archived auth design's citation set: once this change is archived, point code comments that cite D11.4 at `openspec/specs/customer-sites`.
- Archive this change after review.
