// @stvischer/auth-client public API.
export { AuthClient, createAuthClient } from './client.js';
export { EventBus } from './events.js';
export { AuthError, MultiTabUnsupported, NotAuthenticated, SessionRevoked } from './errors.js';
export { indexedDbStorage, memoryStorage } from './storage.js';
export { browserTabCoordinator, singleTabCoordinator } from './tabs.js';
export * as protocol from './protocol.js';

/** npm package name, used by the contract test and the sandbox. */
export const packageName = '@stvischer/auth-client';
