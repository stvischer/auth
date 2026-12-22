// Public API of @stvischer/license-server.
export { createLicenseServer } from './server.js';
export { resolveOptions, DEFAULTS, ConfigurationError } from './config.js';
export { createDatabase, createPool, migrate, transaction, SUPPORTED_SCHEMES } from './db/index.js';
export { runCli, optionsFromEnv, parseDuration } from './cli.js';
export { rotateSigningKey, loadSigningKeys } from './keys.js';
export { hashPassword, verifyPassword } from './passwords.js';
export * as admin from './admin.js';
export * as protocol from './protocol.js';

/** npm package name, used by the contract test and the sandbox. */
export const packageName = '@stvischer/license-server';
