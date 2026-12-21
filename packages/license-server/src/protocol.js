// Protocol constants shared by the three packages. See docs/protocol.md.
// Each package keeps its own copy of this file (design D1); the contract test
// checks that all copies agree. Change all three together.

export const PROTOCOL_VERSION = 1;

export const SERVER_ID_HEADER = 'x-server-id';
export const SERVER_TIME_HEADER = 'x-server-time';

export const PASSWORD_RELAY_GRANT = 'urn:scope:grant-type:password-relay';

export const CLAIMS = Object.freeze({
  SESSION_ID: 'sid',
  SERVER_ID: 'srv',
  OFFLINE_KEY: 'ofk',
  CUSTOMER_ID: 'customer_id',
  LICENSE_ID: 'license_id',
  AUTH_TIME: 'auth_time',
  AMR: 'amr',
});

export const AMR_OFFLINE = 'offline';

export const REVOCATION_REASONS = Object.freeze({
  SUPERSEDED: 'superseded',
  LOGOUT: 'logout',
  LICENSE_INVALID: 'license_invalid',
  REVOKED: 'revoked',
});

export const ERRORS = Object.freeze({
  INVALID_TOKEN: 'invalid_token',
  SESSION_REVOKED: 'session_revoked',
  CENTRAL_UNAVAILABLE: 'central_unavailable',
  CENTRAL_AVAILABLE: 'central_available',
  LICENSE_UNAVAILABLE: 'license_unavailable',
  REAUTH_REQUIRED: 'reauth_required',
  CENTRAL_LOGIN_UNAVAILABLE: 'central_login_unavailable',
  INVALID_GRANT: 'invalid_grant',
  INVALID_REQUEST: 'invalid_request',
  INVALID_CLIENT: 'invalid_client',
  LICENSE_INVALID: 'license_invalid',
  SERVER_FORBIDDEN: 'server_forbidden',
  SERVER_BLOCKED: 'server_blocked',
  RATE_LIMITED: 'rate_limited',
});

export const WS_MESSAGES = Object.freeze({
  AUTH: 'auth',
  SUBSCRIBED: 'subscribed',
  SESSION_REVOKED: 'session.revoked',
  MODE: 'mode',
  REAUTH_REQUIRED: 'reauth_required',
});

export const CLOSE_CODES = Object.freeze({
  REVOKED: 4001,
  UNAUTHORIZED: 4401,
});

export const MODES = Object.freeze({ ONLINE: 'online', OFFLINE: 'offline' });

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

export const TOKEN_TYPES = Object.freeze({
  ACCESS: 'at+jwt',
  LOGOUT: 'logout+jwt',
  LEASE: 'license-lease+jwt',
  OFFLINE_PROOF: 'offline-proof+jwt',
});

export const CUSTOMER_SERVER_PATHS = Object.freeze({
  AUTHORIZE: '/auth/authorize',
  TOKEN: '/auth/token',
  OFFLINE_TOKEN: '/auth/offline/token',
  LOGOUT: '/auth/logout',
  STATUS: '/auth/status',
  BACKCHANNEL_LOGOUT: '/auth/backchannel-logout',
  EVENTS: '/auth/events',
});

export const LICENSE_SERVER_PATHS = Object.freeze({
  LEASE: '/sync/lease',
  ACCOUNTS: '/sync/accounts',
  OFFLINE_EVENTS: '/sync/offline-events',
  SESSION_LOGOUT: '/session/logout',
});

export const CLIENT_EVENTS = Object.freeze([
  'authenticated',
  'tokenRefreshed',
  'forcedLogout',
  'loggedOut',
  'connection',
  'modeChanged',
  'reauthRequired',
  'error',
]);

export const TAB_MESSAGES = Object.freeze([
  'token',
  'refreshRequest',
  'refreshResult',
  'hello',
  'state',
  'authenticated',
  'forcedLogout',
  'loggedOut',
  'modeChanged',
  'reauthRequired',
]);

/** Web Lock and BroadcastChannel names for one client id. */
export const tabNames = (clientId) => ({
  leaderLock: `auth-client:${clientId}:leader`,
  loginLock: `auth-client:${clientId}:login`,
  channel: `auth-client:${clientId}`,
});
