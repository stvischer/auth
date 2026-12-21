# Spec Delta

## ADDED Requirements

### Requirement: Second site for customer A
With `--profile sites`, the sandbox SHALL also run `customer-a-east` at `http://customer-a-east.localhost`: a separate site of customer A, from the same customer-server code, with its own server UUID, state volume, uplink proxy and fault paths. The seed file SHALL register both customer A sites with their own back-channel URIs. Site-specific CLI commands SHALL take `--site east`.

#### Scenario: Same account, two sites
- **WHEN** the stack runs with `--profile sites` and alice logs in at `customer-a.localhost` and then at `customer-a-east.localhost`
- **THEN** the first browser receives `forcedLogout('superseded')` within 2 s, and `whoami` at each site shows a different `srv`

#### Scenario: Token does not cross sites
- **WHEN** a request carrying alice's access token from `customer-a.localhost` is sent to `customer-a-east.localhost/api/whoami`
- **THEN** it is answered `401` with `error="invalid_token"`

#### Scenario: Fault on one site only
- **WHEN** a developer runs `npm run sandbox -- fault license cut --customer a --site east`
- **THEN** `customer-a-east` goes offline, and `customer-a` stays online

#### Scenario: Two-site outage reconciled
- **WHEN** alice has logged in online once at each customer A site, both sites are then cut from the license server, alice logs in offline at each site (first at `customer-a`, then at `customer-a-east`), and `heal` is run
- **THEN** after both journals are uploaded, only the session at `customer-a-east` remains, and the browser at `customer-a` receives `forcedLogout('superseded')`
