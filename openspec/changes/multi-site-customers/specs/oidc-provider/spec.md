# Spec Delta

## MODIFIED Requirements

### Requirement: Per-customer client registration
Each customer SHALL be registered with a `client_id`, client credentials, a resource identifier (audience) and an optional client-level `backchannel_logout_uri`. Its customer servers are told apart by their server UUIDs (see `customer-server-login`), not by separate registrations. The client-level back-channel URI SHALL serve only sites that have no back-channel URI of their own (see `customer-sites`).

#### Scenario: Registering a customer
- **WHEN** an operator registers a customer through the seeding CLI
- **THEN** any customer server with that customer's client credentials and a UUID can relay logins, and tokens issued for it carry that customer's audience

#### Scenario: Single-site customer keeps working unchanged
- **WHEN** a customer has a client-level back-channel URI and one site without a URI of its own
- **THEN** logout tokens for that site's sessions go to the client-level URI, as before this change
