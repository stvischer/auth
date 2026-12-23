# Changelog

## 0.1.0-alpha.2 (2026-12-22)

First version on npmjs.com; it installs without a token. No changes to the code.

## 0.1.0-alpha.1 (2026-12-21)

First alpha of the client library for the customer's front end. It is meant for a pilot. The API and event names may still change before 1.0.

### Requirements

- A current browser, or Node.js 22.5 or later (uses the global `fetch`, `WebSocket` and `crypto.subtle`). No dependencies.
- A customer server running `@stvischer/auth-server` 0.1.0-alpha.1. The client talks only to that server.

### Features

- **Sign-in and API calls:**
  - `login()` (Authorization Code + PKCE) and `logout()`.
  - `fetch()` attaches the access token and refreshes it before it expires.
- **Events:** `authenticated`, `forcedLogout` (`superseded`, `revoked`, `license_invalid`), `loggedOut`, `modeChanged` (online/offline), `reauthRequired` and `error`.
- **Forced logout within about a second** when the same account logs in elsewhere, over the customer server's WebSocket. If the socket is down, the next API call or refresh logs out.
- **Offline continuation:**
  - A non-extractable key in IndexedDB signs a proof for each offline token.
  - After recovery, the client switches back to central refresh.
- **Several tabs share one session:**
  - A leader tab refreshes and holds the single WebSocket. The other tabs get tokens and events over a BroadcastChannel, and each tab emits an event exactly once.
  - Another tab takes over when the leader closes or freezes.
  - `login()` is coordinated across tabs.
- **Token storage:** access tokens stay in memory. Only the refresh token and the offline key are stored.
- **TypeScript types** are included.

### Known limitations

- **Tested in Chromium and Node.js only.** Firefox and Safari are untested.
- **Browsers without Web Locks or BroadcastChannel** fall back to one session per tab and emit `error` with `MultiTabUnsupported`.
