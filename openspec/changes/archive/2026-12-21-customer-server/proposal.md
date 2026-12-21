## Why

The sandbox (`test-environment`) still runs `customer-a` and `customer-b` from `sandbox/stub/server.mjs`, a placeholder that only proves the hostnames and fault paths. Nothing in the sandbox exercises `@scope/auth-server` yet, so none of the flows the sandbox exists for (displacement, forced logout over the WebSocket, offline fallback) can be tried. The sandbox needs a real customer server: a small app that wires `@scope/auth-server` the way a customer would, protects a demo API with it, and serves the demo app. This change splits section 3 of `test-environment` out into its own change, so it can be planned and built alongside sections 7 and 8 of `add-central-auth-single-session`.

## What Changes

- Add `sandbox/customer-server/`, a plain Node `http` app (no framework) that runs as `customer-a` and `customer-b`. All per-customer settings come from environment variables; the code is the same for both.
- Give each customer server its own `.env` file (`sandbox/customers/customer-a.env`, `customer-b.env`) holding its **server UUID** (`SERVER_ID`), which `@scope/auth-server` sends with every call to the license server and which the license server uses to link users to that server (auth change D13).
- Mount the `@scope/auth-server` endpoints: the login form and token endpoints (`/auth/authorize`, `/auth/token`, `/auth/logout`), `/auth/status`, the `/auth/events` WebSocket, `/auth/offline/*` and the back-channel logout endpoint. The customer server adds no auth logic of its own. It is also the reference example of "plain `http` usage" for the package README.
- Protect `GET /api/whoami` (token `sub`, `sid`, `iss`, `amr`, `exp`, and the answering instance) and `GET /api/slow?ms=` (capped at 30000 ms) with `verifyRequest`.
- Serve the demo app from `sandbox/demo-app/` at `/` and `packages/client/src` at `/vendor/auth-client/`, with no build step and no path traversal outside those folders.
- Expose `GET /healthz` for the container health check and report readiness through `/auth/status`.
- Replace the stub in the `customer-a` and `customer-b` Compose services, and give each its own persistent volume for the offline key, JWKS cache, lease, denylist snapshot and the credential store, where users are stored at their first login so they can log in while the license server is unreachable.
- Add the optional `multi` Compose profile: a second customer A instance (`customer-a-2`) with the Redis adapters on, behind Caddy round-robin.
- Remove the customer role from `sandbox/stub/server.mjs` once the services no longer use it.

## Capabilities

### New Capabilities
- `sandbox-customer-server`: The sandbox's customer web server: configuration from the environment including the server UUID, mounting of the `@scope/auth-server` endpoints, the protected demo API, static serving of the demo app and the client library, health reporting, persistent state across restarts, and the optional multi-instance setup.

### Modified Capabilities
<!-- None: openspec/specs/ is empty. The related sandbox specs (sandbox-stack, sandbox-demo-app) belong to the unarchived change test-environment; this change implements the customer-server side of their requirements without changing them. -->

## Impact

- **New code**: `sandbox/customer-server/` (server entry, config, routes, static file serving, tests). Nothing in it is published; no package may import from it.
- **Changed files**: `sandbox/compose.yaml` (customer services, `env_file` per customer, volumes, `multi` profile), new `sandbox/customers/*.env`, `sandbox/seed.json` (client secrets), `sandbox/Caddyfile` (round-robin for customer A under `multi`), `sandbox/stub/server.mjs` (customer role removed), `openspec/changes/test-environment/tasks.md` (section 3 points here).
- **Dependency on `add-central-auth-single-session`**: needs the `@scope/auth-server` core from section 7 (discovery config with `SERVER_ID`, login front and credential store, `verifyRequest`, back-channel handler, WebSocket attach, `/auth/status`), the password relay grant on the license server (tasks 3.3–3.4) and the `allowInsecureLocalhost` flag (task 1.10). The offline endpoints arrive with section 8, and the `multi` profile needs the Redis adapters (tasks 7.5 and 7.8). Each part of this change can land as soon as the matching package feature exists.
- **Dependencies**: none beyond `@scope/auth-server` (workspace) and Node built-ins. The WebSocket library comes in through `@scope/auth-server`.
- **Sandbox behaviour**: once this lands, `sandbox up` reports real customer-server health and mode, and the demo app (test-environment section 8) has a server to run on.
