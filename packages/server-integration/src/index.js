// Public API of @scope/auth-server.
export { createAuthServer } from './auth-server.js';
export { resolveOptions, DEFAULTS, ConfigurationError } from './config.js';
export { createSqliteAdapter, createCredentialStore } from './credentials.js';
export * as protocol from './protocol.js';

/** npm package name, used by the contract test and the sandbox. */
export const packageName = '@scope/auth-server';
