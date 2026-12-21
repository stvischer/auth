# @stvischer/auth-client

Client library for applications that sign in through a customer server running `@stvischer/auth-server`.

It covers login with Authorization Code + PKCE, keeps access tokens in memory, and refreshes them. When the license server is unreachable it continues the session offline. It holds the session events WebSocket and turns every way a session can end into one event bus. In browsers, all tabs of one origin share one session.

It has no dependencies and uses only `fetch`, `WebSocket` and `crypto.subtle`. It runs in current browsers and in Node.js 22 or later, which provides a global `WebSocket`.

The library talks **only to its customer server** (`serverUrl`), never to the license server.

## Usage

```js
import { createAuthClient } from '@stvischer/auth-client';

const client = createAuthClient({
  serverUrl: 'https://app.customer-a.example', // the customer server
  clientId: 'customer-a',
  redirectUri: 'https://app.customer-a.example/callback', // default in browsers: `${location.origin}/`
});

// On the redirect page (or on every page load):
if (client.isRedirectCallback()) {
  await client.handleRedirectCallback(); // checks state, exchanges the code
  history.replaceState(null, '', '/');
}
await client.ready; // a running session (other tab, or stored refresh token) is restored

if (!client.isAuthenticated) await client.login(); // sends the browser to the login form

const res = await client.fetch('/api/orders'); // Authorization: Bearer … attached
```

`client.fetch(input, init)` resolves relative URLs against `serverUrl`. It refuses other origins, so the token never leaves the customer server. It refreshes a token that is about to expire before sending. On `401 invalid_token` it refreshes once and retries once; concurrent requests share one refresh. Without a session it rejects with `NotAuthenticated` and sends nothing. A request body must be re-sendable (a string, `FormData`, `Blob`, …), because the retry sends it again.

`client.logout()` ends the session at the customer server, which relays it to the license server. It then closes the WebSocket, clears the tokens and emits `loggedOut` in every tab.

### Node.js

Node has no redirect, so pass an `authorize(url)` function that drives the login form and returns the callback URL. `login()` then runs the whole flow and resolves with the user's claims:

```js
const client = createAuthClient({
  serverUrl, clientId, redirectUri: 'http://localhost/callback',
  authorize: async (authorizeUrl) => submitLoginFormSomehow(authorizeUrl), // → callback URL with ?code=…&state=…
});
const user = await client.login();
```

The default storage in Node is in memory. Pass `storage` to keep the session across restarts.

## Events

`client.events` has `on(event, listener)`, which returns an unsubscribe function, plus `once`, `off` and `on('*', (payload, name) => …)`. Every event is emitted after the client state has been updated: inside a `forcedLogout` listener, `client.isAuthenticated` is already `false`. If a listener throws, the other listeners still run, and the error is emitted as `error`.

| Event | Payload | When |
| --- | --- | --- |
| `authenticated` | `{ user, sid }` (ID token claims) | Login finished, or a session was restored or reached this tab from another one |
| `tokenRefreshed` | `{ expiresAt }` | Access token renewed (central refresh or offline renewal) |
| `forcedLogout` | `{ reason, sid }`. `reason` is `superseded`, `license_invalid` or `revoked` | The server ended the session. Comes from the WebSocket, a `401 session_revoked`, or `invalid_grant` on refresh |
| `loggedOut` | `{ sid }` | `logout()` was called, in this tab or another one |
| `connection` | `{ state, code? }`. `state` is `connecting`, `open` or `closed` | Session WebSocket status (leader tab only) |
| `modeChanged` | `{ mode }`. `mode` is `online` or `offline` | The customer server switched to or from fallback mode |
| `reauthRequired` | `{ reason, sid }` | An offline session must sign in again: an offline login after recovery, or a session too old |
| `error` | `{ error }` | Errors that don't belong to one request, such as `MultiTabUnsupported` or a failed background refresh |

Errors: `AuthError` (`code`, `description`, `status`), `NotAuthenticated`, `SessionRevoked` (`reason`), `MultiTabUnsupported`.

### UI snippets

A dialog for forced logouts:

```js
client.events.on('forcedLogout', ({ reason }) => {
  const text = {
    superseded: 'You were signed out because your account signed in somewhere else.',
    license_invalid: 'Your organization’s license is no longer active.',
  }[reason] ?? 'Your session has ended.';
  showDialog(text, { action: 'Sign in again', onAction: () => client.login() });
});

client.events.on('reauthRequired', () => {
  showDialog('The connection to the login service is back. Please sign in again.', {
    action: 'Sign in', onAction: () => client.login(),
  });
});
```

A "limited mode" banner:

```js
const banner = document.querySelector('#limited-mode');
client.events.on('modeChanged', ({ mode }) => {
  banner.hidden = mode === 'online';
  banner.textContent = 'Limited mode: the central login service is unreachable. You stay signed in; new sign-ins only work for users who signed in here before.';
});
client.events.on('connection', ({ state }) => {
  document.body.classList.toggle('events-disconnected', state === 'closed');
});
```

## Offline continuation

When `/auth/token` answers `503 central_unavailable`, the client asks `/auth/offline/token` for an offline access token. It presents the last access token and a proof signed with its offline key. The key is a non-extractable ES256 key created at every login; its thumbprint went into the authorize request as `ofk`. The client keeps renewing offline tokens while the server is offline. When the server reports `online` again, through the WebSocket or `/auth/status` polling, the client goes back to central refresh, and the session continues. Sessions created by an offline login have no refresh token: after the recovery grace time the server answers `reauth_required`, and the client emits `reauthRequired`.

A `503 license_unavailable` (no valid license lease) keeps the session but fails the request with `AuthError('license_unavailable')`.

## Several browser tabs

All tabs of one origin and `clientId` share one session:

- **Leader**: one tab holds the Web Lock `auth-client:<clientId>:leader`. Only the leader refreshes tokens, renews offline tokens, polls the mode and holds the WebSocket, so there is one connection per browser. When the leader tab closes, another tab takes over. If the leader doesn't answer a `refreshRequest` within `followerTimeoutMs` (5 s), for example because it is frozen in the background, the asking tab steals the lock.
- **Channel**: the tabs talk on the BroadcastChannel `auth-client:<clientId>`. New tokens, `authenticated`, `forcedLogout`, `loggedOut`, `modeChanged` and `reauthRequired` reach every tab, and each tab emits them exactly once. A new tab asks for the state (`hello`) and starts authenticated without a redirect.
- **Login**: `login()` is serialized with the lock `auth-client:<clientId>:login`. If another tab sent the browser to the login form moments before (15 s), the tab waits for that login instead of starting a second one.
- **Storage**: the refresh token and the non-extractable offline `CryptoKey` live in IndexedDB (`auth-client:<clientId>`), so every tab and a new leader can reach them. Access tokens stay in memory and travel only over the BroadcastChannel.
- Browsers without Web Locks or BroadcastChannel fall back to single-tab mode, where each tab has its own session. The client emits `error` with `MultiTabUnsupported` in that case.

Two browsers or browser profiles are two sessions: the newer login displaces the older one.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `serverUrl` | required | The customer server |
| `clientId` | required | Names the locks, channel and IndexedDB database |
| `redirectUri` | browser: `${location.origin}/` | Must be on the customer server's origin, or registered in its `redirectUris` |
| `storage` | IndexedDB in browsers, memory in Node | `{ get(key), set(key, value), delete(key) }`, all async. Holds the refresh token, offline key, user claims and the pending login |
| `authorize` | none | `(url) => Promise<callbackUrl>`: runs the login form without a redirect (Node, tests) |
| `navigate` | `location.assign` | How `login()` redirects |
| `tabs` | auto | `false` forces single-tab mode |
| `fetch`, `WebSocket` | globals | Injectable implementations |
| `sessionEvents` | `true` | Open the session events WebSocket |

### Timers

| Option | Default | What it controls |
| --- | --- | --- |
| `refreshSkewSeconds` | 30 | Refresh this long before the access token expires (at most half its lifetime) |
| `modePollIntervalSeconds` | 15 | `/auth/status` polling while offline (leader only) |
| `reconnect.baseMs` / `reconnect.maxMs` | 1000 / 30000 | WebSocket reconnect backoff with jitter, capped at 30 s. No reconnect after close code 4001 |
| `followerTimeoutMs` | 5000 | A follower waits this long for the leader's `refreshResult` before taking over |
| `helloTimeoutMs` | 300 | How long a new tab waits for another tab's state at startup |
| (fixed) | 5 s | Retry delay after a failed background refresh |
| (fixed) | 15 s / 2 min | A `login()` waits for another tab's login only if that one started less than 15 s ago, and for at most 2 min |

## Development

```sh
npm test                      # Node tests with a fake customer server
npm run test:browser          # from the repo root: headless Chromium multi-tab tests (Playwright)
```

This package works on its own: it must not import from sibling packages.
