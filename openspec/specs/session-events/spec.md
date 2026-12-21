# session-events Specification

## Purpose

The WebSocket channel from a customer server to its clients that pushes forced logouts and mode changes in real time, across instances, with liveness checks and the revoked state on reconnect.

## Requirements

### Requirement: Authenticated WebSocket session channel on the customer server
The customer server (`@<scope>/auth-server`) SHALL expose a WebSocket endpoint for session events. A connection SHALL authenticate with a valid access token, either central or offline, sent in the first message, and is then subscribed to that token's `sid`.

#### Scenario: Successful subscription
- **WHEN** a client opens the WebSocket and sends `{"type":"auth","access_token":"<valid JWT>"}` within 10 seconds
- **THEN** the server replies `{"type":"subscribed","sid":"<sid>","mode":"online"|"offline"}`

#### Scenario: Invalid or missing auth
- **WHEN** a client sends an invalid token, or no auth message within 10 seconds
- **THEN** the server closes the connection with close code 4401

### Requirement: Forced logout signal
When a subscribed session is revoked, the customer server SHALL send a `session.revoked` message to every connection subscribed to that `sid` and then close those connections with close code 4001. This SHALL apply whether the revocation came from the license server's back-channel or from the customer server's own offline session manager.

#### Scenario: User displaced by another login (online)
- **WHEN** session S1 is superseded by a new central login while the S1 client is connected
- **THEN** the S1 client receives `{"type":"session.revoked","sid":"S1","reason":"superseded"}` within 2 seconds of the license server committing the revocation, and the connection is closed with code 4001

#### Scenario: User displaced by another login (offline)
- **WHEN** the customer server is in offline mode and the same account logs in again through the offline login
- **THEN** the earlier session's client receives `session.revoked` with reason `superseded`, and the connection is closed with code 4001

#### Scenario: Other sessions unaffected
- **WHEN** session S1 is revoked
- **THEN** connections subscribed to other sessions receive no message

### Requirement: Mode notifications
The customer server SHALL send `{"type":"mode","mode":"online"|"offline"}` to all connections whenever its connectivity mode changes.

#### Scenario: Central server goes down
- **WHEN** the customer server switches to offline mode
- **THEN** every connected client receives `{"type":"mode","mode":"offline"}`

### Requirement: Revoked state on reconnect
When a client subscribes with a token whose `sid` is already revoked, the server SHALL immediately send `session.revoked` and close the connection with code 4001.

#### Scenario: Client was offline during revocation
- **WHEN** a client reconnects after its session was revoked while it was disconnected
- **THEN** it immediately receives `session.revoked` with the original reason

### Requirement: Delivery across customer server instances
When the customer server runs as several instances with the Redis adapter configured, session events SHALL reach the subscribed connection regardless of which instance holds it.

#### Scenario: Multi-instance deployment
- **WHEN** the back-channel logout arrives at instance 1 and the client is connected to instance 2
- **THEN** the client still receives the `session.revoked` message

### Requirement: Liveness
The server SHALL send pings at a fixed interval (default 30 seconds) and close connections that do not respond.

#### Scenario: Dead connection
- **WHEN** a client misses two consecutive pongs
- **THEN** the server closes the connection
