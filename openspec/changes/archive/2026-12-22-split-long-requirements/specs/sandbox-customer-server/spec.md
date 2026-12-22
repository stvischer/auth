# Spec Delta

## MODIFIED Requirements

### Requirement: One customer server, configured from the environment
The sandbox SHALL run customer A and customer B from the same customer-server code in `sandbox/customer-server/`. Every per-customer setting (server UUID, issuer URL, public URL, client id and secret, instance name, state directory, `offlineLogin`, offline store key, Redis URL, timing values) MUST come from environment variables. The audience MUST be derived from the origin of the public URL.

#### Scenario: Two customers from one code base
- **WHEN** the stack is up
- **THEN** `customer-a` and `customer-b` run the same entry file, and differ only in their environment

#### Scenario: Missing required setting
- **WHEN** the customer server is started without `ISSUER_URL`
- **THEN** it exits with a non-zero code before listening, and the log names `ISSUER_URL`

#### Scenario: Server UUID from the customer's .env
- **WHEN** the stack is up
- **THEN** customer A and customer B report different `SERVER_ID` values, each equal to the one in its `sandbox/customers/<customer>.env`, and the license server lists both UUIDs for the right customer

#### Scenario: Invalid server UUID
- **WHEN** `SERVER_ID` in `customer-a.env` is not a valid UUID
- **THEN** customer A refuses to start and names `SERVER_ID`

#### Scenario: Offline login without a store key
- **WHEN** `OFFLINE_LOGIN=true` is set but `OFFLINE_STORE_KEY` is empty
- **THEN** the customer server refuses to start and names `OFFLINE_STORE_KEY`

#### Scenario: Secrets are masked in the log
- **WHEN** the customer server starts
- **THEN** the logged configuration shows the issuer, public URL, client id and timing values, and shows the client secret and offline store key only as masked values

## ADDED Requirements

### Requirement: Server UUID from the customer's .env file
The server UUID (`SERVER_ID`) MUST come from a per-customer `.env` file (`sandbox/customers/<customer>.env`) and MUST be a valid UUID.

#### Scenario: Server UUID missing
- **WHEN** `SERVER_ID` is not set for customer B
- **THEN** customer B refuses to start and names `SERVER_ID`

### Requirement: Configuration is checked and logged at start
The server MUST refuse to start, with a message naming the variable, when a required variable is missing or malformed, and MUST log its resolved configuration at start with secrets masked.

#### Scenario: Malformed public URL
- **WHEN** the customer server is started with a `PUBLIC_URL` that is not an http(s) URL
- **THEN** it exits with a non-zero code before listening, and the log names `PUBLIC_URL`
