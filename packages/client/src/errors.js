// Typed errors of @stvischer/auth-client.

export class AuthError extends Error {
  /**
   * @param {string} code  OAuth or protocol error code, e.g. `invalid_grant`, `license_invalid`
   * @param {string} [description]
   * @param {{ status?: number, cause?: unknown }} [options]
   */
  constructor(code, description, options = {}) {
    super(description ? `${code}: ${description}` : code, { cause: options.cause });
    this.name = 'AuthError';
    this.code = code;
    this.description = description;
    this.status = options.status;
  }
}

/** A request was attempted while no session exists. The request was not sent. */
export class NotAuthenticated extends AuthError {
  constructor() {
    super('not_authenticated', 'no active session');
    this.name = 'NotAuthenticated';
  }
}

/** The session ended (forced logout, logout or re-authentication) while the request was pending. */
export class SessionRevoked extends AuthError {
  constructor(reason = 'revoked') {
    super('session_revoked', reason);
    this.name = 'SessionRevoked';
    this.reason = reason;
  }
}

/** Browser lacks Web Locks or BroadcastChannel: each tab runs its own session. */
export class MultiTabUnsupported extends Error {
  constructor(missing) {
    super(`multi-tab coordination unavailable (missing ${missing}); running in single-tab mode`);
    this.name = 'MultiTabUnsupported';
  }
}
