# Central auth with single sessions

This monorepo is a central license server and two libraries. Together they give every customer's application one login, with **one active session per account**: a new login anywhere displaces the old one at once. They also keep users working when the central server is unreachable.

| Package | Runs on | Role |
| --- | --- | --- |
| [`@stvischer/license-server`](packages/license-server) | central host | OAuth 2.0 / OpenID Provider (`oidc-provider`) with licenses, single-session enforcement, back-channel logout, leases and account sync |
| [`@stvischer/auth-server`](packages/server-integration) | each customer's web server | Login form, relay to the license server, token checks, session events WebSocket, offline fallback |
| [`@stvischer/auth-client`](packages/client) | browser SPAs and Node | PKCE login, token refresh, offline continuation, forced-logout events, shared session across tabs |

The wire protocol (headers, grants, claims, messages, error codes) is in [`docs/protocol.md`](docs/protocol.md). The specs are in [`openspec/specs`](openspec/specs). The design and its decisions (D1–D13) are in [`openspec/changes/archive/2026-12-21-add-central-auth-single-session/design.md`](openspec/changes/archive/2026-12-21-add-central-auth-single-session/design.md).

## Architecture

```text
browser tabs (auth-client)  ──PKCE, /auth/*──────────►  customer server (auth-server)  ──relay grant, X-Server-Id──►  license server
  leader: refresh,          ◄──session.revoked, mode──     login form, token checks,      ◄──back-channel logout─────    oidc-provider,
  WebSocket, mode poll           (WebSocket)                denylist, /auth/events,          (signed, from outbox)       sessions in MariaDB,
  followers: BroadcastChannel                               offline: lease, credential                                   leases, account sync
                                                            store, journal
```

- **Browsers never talk to the license server.** The client library logs in at its own customer server (Authorization Code + PKCE). That server's login form relays the credentials to the license server with the **password relay grant**, authenticated with the customer's client credentials and the server's UUID (`X-Server-Id`). Refresh and logout take the same path.
- **Single session:** a login at the license server revokes the account's older session in the same transaction. A transactional outbox delivers a signed **back-channel logout** to the customer server. The customer server adds the session to its denylist, and its WebSocket pushes `session.revoked` to the old browser, which emits `forcedLogout('superseded')` within about a second. If the socket is down, the next API call (`401 session_revoked`) or refresh (`invalid_grant`) has the same effect.
- **Offline fallback:** if the license server is unreachable, the customer server switches to offline mode. Running sessions continue with short-lived offline tokens, bound to a non-extractable key in the browser. Users who have logged in at that server before can log in against an encrypted local credential store. All of this is allowed only while a signed **license lease** is valid. After recovery, the offline journal goes back to the license server, continued sessions return to central refresh, and offline-login sessions are asked to sign in again.
- **Tabs:** all tabs of one browser share a session. One leader tab refreshes and holds the single WebSocket; the others get tokens over a BroadcastChannel.

## Onboarding a new customer server

1. **License server:** add the customer, its license, its OAuth client and its accounts with a seed file or the CLI (see the [license server README](packages/license-server/README.md)):
   - `clientId` and a strong `clientSecret`;
   - `audience`: the customer server's public URL;
   - `backchannelLogoutUri`: `https://<customer server>/auth/backchannel-logout`;
   - `offlineLogin`: on or off;
   - the license's `leaseGracePeriodSeconds`.
2. **Customer server:** generate a UUID for the server (`uuidgen`) and put it into its `.env` as `SERVER_ID`, together with the issuer URL, client id and secret, a state directory, and `OFFLINE_STORE_KEY` if offline login is on. Mount `@stvischer/auth-server` as shown in its [README](packages/server-integration/README.md): `handle()` for `/auth/*`, `verifyRequest()` on API routes, and `attach()` for the WebSocket.
3. Try the integration in the [sandbox](sandbox/README.md) first: `sandbox/customer-server` is the reference customer server.
4. **First start online:** the server registers its UUID at the license server on its first call; the license server alerts `new_server_uuid`. Check `GET /auth/status`: `lease.valid` must be `true` before relying on the fallback. Offline login works for a user only after that user's first online login at this server.
5. **Application:** use `@stvischer/auth-client` with `serverUrl` set to the customer server (see the [client README](packages/client/README.md)), and handle `forcedLogout`, `modeChanged` and `reauthRequired` in the UI.
6. Several instances of one customer server share the same `SERVER_ID`, state directory and a Redis (`redisUrl`).

## Fallback configuration and its trade-offs

| Setting | Where | Effect |
| --- | --- | --- |
| `offlineLogin` | customer seed + `auth-server` option | Allows logins during outages for users known to the server. Stores encrypted password verifiers on the customer server |
| `leaseGracePeriodSeconds` | license (`license grace`) | How long a customer server may operate without reaching the license server (default 72 h) |
| `offlineSessionMaxAgeSeconds` | `auth-server` | How long after its login a session may continue offline (default 12 h) |
| `offlineTokenTtlSeconds` | `auth-server` | Lifetime of offline tokens; renewals check revocation and the lease (default 15 min) |
| `reauthGraceSeconds` | `auth-server` | After recovery, how long offline-login sessions keep working (default 10 min) |
| `healthCheck.*` | `auth-server` | How quickly the server switches modes (default: 3 failed checks 15 s apart) |

The trade-offs:

- **Password verifiers on customer servers** (`offlineLogin`). They are protected by argon2id, AES-GCM and server binding, but a full compromise of a customer server and its store key allows offline guessing. Enable it only where logins during outages are needed.
- **Single session during an outage is local.** It holds per customer server, and the newest login wins once the journal is uploaded. A user could briefly hold one session per offline server.
- **Revocations at the license server** (suspended license, disabled account, password change) reach an offline server only after recovery. The lease grace period, the session age limit and the offline token lifetime bound that window.

## Installing the packages

The packages are published to GitHub Packages under the `@stvischer` scope. Versions with a suffix such as `0.1.0-alpha.1` are pre-releases under the dist-tag `alpha`; they are never installed as `latest`.

Point the scope at GitHub Packages in the project's `.npmrc`, with a GitHub token that can read packages (`read:packages`), supplied through the environment:

```ini
@stvischer:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then install what each side needs:

```sh
npm install @stvischer/license-server@alpha   # the central server
npm install @stvischer/auth-server@alpha      # each customer server
npm install @stvischer/auth-client@alpha      # the customer's front end
```

## Trying it out

The [sandbox](sandbox/README.md) runs the whole system locally: the license server with MariaDB and Redis, two customer servers with a demo app, and fault injection (network cuts, license server down, clock skew, license suspension). Start it with `npm run sandbox -- up`, open <http://customer-a.localhost>, and follow the walkthroughs in its README. It is also the quickest way to see a customer server integration end to end before onboarding a real one.

## Repository

```text
packages/   the three npm packages (each stands alone; no imports between them)
docs/       protocol.md
test/       contract, browser (Playwright), E2E and install tests across the packages
sandbox/    Docker stack for manual and automated testing: see sandbox/README.md
openspec/   design, specs and task lists
```

### Tests

```sh
npm install
npx playwright install chromium-headless-shell       # once, for the browser tests
export TEST_DATABASE_URL=mariadb://root:test@127.0.0.1:33306/license_test
export TEST_REDIS_URL=redis://127.0.0.1:36379/0
npm test                 # each package's own tests
npm run test:contract    # the packages agree on docs/protocol.md
npm run test:browser     # multi-tab behaviour in headless Chromium
npm run test:e2e         # real license server + MariaDB, auth server, clients in Node and Chromium
npm run test:install     # npm pack → install into an empty project → import
npm run lint && npm run format:check && npm run typecheck
```

Releases are per package, by tag: `license-server@x.y.z`, `auth-server@x.y.z` or `auth-client@x.y.z` (see `.github/workflows/release.yml`).
