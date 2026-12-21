// The OpenID Provider (design D3): oidc-provider with a MariaDB adapter, ES256 JWT access tokens
// per customer audience, the password relay grant (D13) and license/session checks on refresh (D9).
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import Provider, { errors } from 'oidc-provider';
// oidc-provider has no public API for wrapping a built-in grant. These internal modules are pinned
// by the exact dependency version in package.json; the provider tests break loudly if they move.
import * as grantHelpers from 'oidc-provider/lib/helpers/grants.js';
import { handler as refreshTokenHandler, parameters as refreshTokenParameters } from 'oidc-provider/lib/actions/grants/refresh_token.js';
import { CLAIMS, ERRORS, LICENSE_SERVER_PATHS, PASSWORD_RELAY_GRANT, REVOCATION_REASONS } from '../protocol.js';
import { verifyAgainstDummy, verifyClientSecret, verifyPassword } from '../passwords.js';
import * as repo from '../repository.js';
import { ServerIdentityError } from '../server-identity.js';
import { createAdapterClass } from './adapter.js';

const RELAY_GTY = 'password_relay';
const OIDC_SCOPE = 'openid email profile';
const API_SCOPE = 'api';

/** A token-endpoint error with any status and error code. */
function oauthError(status, error, description) {
  const e = new errors.CustomOIDCProviderError(error, description);
  e.status = status;
  e.statusCode = status;
  e.expose = true;
  return e;
}

const fromIdentityError = (e) => (e instanceof ServerIdentityError ? oauthError(e.status, e.error, e.description) : e);

const epoch = (date) => Math.floor(date.getTime() / 1000);

function errorPage(ctx, out) {
  ctx.type = 'html';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  ctx.body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Login not available</title></head>
<body><h1>Login not available here</h1><p>${esc(out.error)}: ${esc(out.error_description)}</p>
<p>Customer applications sign in through their own server's login page.</p></body></html>`;
}

/**
 * @param {{
 *   options: ReturnType<typeof import('../config.js').resolveOptions>,
 *   pool: import('../db/index.js').Pool,
 *   signingKeys: Record<string, string>[],
 *   sessions: ReturnType<typeof import('../sessions.js').createSessionService>,
 *   identity: ReturnType<typeof import('../server-identity.js').createServerIdentity>,
 *   rateLimiter: ReturnType<typeof import('../rate-limit.js').createRateLimiter>,
 *   metrics: ReturnType<typeof import('../metrics.js').createMetrics>,
 * }} deps
 */
export function createProvider({ options, pool, signingKeys, sessions, identity, rateLimiter, metrics }) {
  const { issuer, accessTokenTtlSeconds, idTokenTtlSeconds, refreshTokenTtlSeconds } = options;

  const resourceServerInfo = (audience) => ({
    scope: API_SCOPE,
    audience,
    accessTokenTTL: accessTokenTtlSeconds,
    accessTokenFormat: 'jwt',
    jwt: { sign: { alg: 'ES256' } },
  });

  const provider = new Provider(issuer, {
    adapter: createAdapterClass(pool),
    jwks: { keys: signingKeys },
    clients: [],
    async findAccount(ctx, id) {
      const account = await repo.findAccount(pool, id);
      if (!account || account.disabled) return undefined;
      return {
        accountId: id,
        claims: async () => ({ sub: id, email: account.email, email_verified: true, name: account.name }),
      };
    },
    claims: { openid: ['sub'], email: ['email', 'email_verified'], profile: ['name'] },
    scopes: ['openid', 'email', 'profile', API_SCOPE],
    responseTypes: ['code'],
    pkce: { required: () => true },
    conformIdTokenClaims: false,
    clientDefaults: {
      grant_types: [PASSWORD_RELAY_GRANT, 'refresh_token'],
      response_types: [],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: 'ES256',
    },
    extraClientMetadata: { properties: ['customer_id', 'audience'] },
    cookies: { keys: [randomBytes(32).toString('base64url')] },
    rotateRefreshToken: true,
    issueRefreshToken: (ctx, client) => client.grantTypeAllowed('refresh_token'),
    ttl: {
      AccessToken: accessTokenTtlSeconds,
      IdToken: idTokenTtlSeconds,
      RefreshToken: refreshTokenTtlSeconds,
      Grant: refreshTokenTtlSeconds,
      Session: refreshTokenTtlSeconds,
      Interaction: 600,
    },
    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      userinfo: { enabled: true },
      // Announced in discovery. Delivery is our own outbox worker (design D6), not the library's.
      backchannelLogout: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: (ctx, client) => client.audience,
        useGrantedResource: () => true,
        getResourceServerInfo(ctx, resource, client) {
          if (resource !== client.audience) throw new errors.InvalidTarget("resource is not this customer's audience");
          return resourceServerInfo(resource);
        },
      },
    },
    async extraTokenClaims(ctx, token) {
      if (token.kind !== 'AccessToken' || !token.sid) return undefined;
      const session = await repo.findSession(pool, token.sid);
      if (!session) return undefined;
      return {
        [CLAIMS.SESSION_ID]: session.id,
        [CLAIMS.CUSTOMER_ID]: session.customerId,
        [CLAIMS.LICENSE_ID]: session.licenseId,
        [CLAIMS.SERVER_ID]: session.serverId,
        [CLAIMS.AUTH_TIME]: epoch(session.authTime),
        ...(session.ofk && { [CLAIMS.OFFLINE_KEY]: session.ofk }),
      };
    },
    discovery: {
      backchannel_logout_session_supported: true,
      password_relay_grant_type: PASSWORD_RELAY_GRANT,
      // The session events WebSocket lives on each customer server (design D7), at this path.
      session_events_endpoint_path: '/auth/events',
      license_lease_endpoint: `${issuer}${LICENSE_SERVER_PATHS.LEASE}`,
      account_sync_endpoint: `${issuer}${LICENSE_SERVER_PATHS.ACCOUNTS}`,
      offline_events_endpoint: `${issuer}${LICENSE_SERVER_PATHS.OFFLINE_EVENTS}`,
      session_logout_endpoint: `${issuer}${LICENSE_SERVER_PATHS.SESSION_LOGOUT}`,
    },
    renderError: errorPage,
  });
  provider.proxy = true;
  // Client secrets are stored hashed (passwords.js): compare the presented secret's hash instead of
  // the library's plain-text comparison. Customer clients authenticate with client_secret_basic only,
  // so the secret is never needed as an HMAC key.
  provider.Client.prototype.compareClientSecret = function compareClientSecret(actual) {
    return verifyClientSecret(actual, this.clientSecret);
  };

  const helpers = Object.fromEntries(Object.entries(grantHelpers).map(([name, fn]) => [name, fn.bind(undefined, provider)]));

  // ---------- password relay grant ----------

  async function passwordRelay(ctx) {
    const { client } = ctx.oidc;
    const customerId = client.customer_id;
    if (!customerId) throw new errors.UnauthorizedClient('only customer clients may use the password relay grant');
    const server = await identity.check(ctx.headers, { customerId }).catch((e) => {
      throw fromIdentityError(e);
    });

    const { username, password, ofk } = ctx.oidc.params;
    if (!username || !password) throw new errors.InvalidRequest('username and password are required');
    if (ofk !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(ofk)) throw new errors.InvalidRequest('ofk must be a base64url SHA-256 thumbprint');
    const email = String(username).toLowerCase();
    // The customer server's view of the end user (it alone knows its proxies). Only an IP address is
    // taken: anything else would let a caller invent a fresh rate-limit key per request.
    const endUserIp = String(ctx.oidc.params.end_user_ip ?? '').trim();
    const ip = isIP(endUserIp) ? endUserIp : ctx.ip;
    const limits = options.rateLimits;
    if (
      !rateLimiter.hit(`account:${email}`, limits.account) ||
      !rateLimiter.hit(`ip:${ip}`, limits.ip) ||
      !rateLimiter.hit(`server:${server.id}`, limits.server)
    ) {
      metrics.inc('relay_rate_limited_total', { customer: customerId });
      throw oauthError(429, ERRORS.RATE_LIMITED, 'too many login attempts, try again later');
    }

    const account = await repo.findAccountByEmail(pool, email);
    const passwordOk = account ? await verifyPassword(password, account.passwordHash) : await verifyAgainstDummy(password);
    // One message for unknown account, wrong password and foreign account: no account probing.
    if (!account || !passwordOk || account.customerId !== customerId) {
      metrics.inc('relay_login_failed_total', { customer: customerId });
      throw new errors.InvalidGrant('invalid username or password');
    }
    if (account.disabled) throw new errors.InvalidGrant('account disabled');

    const license = await repo.findLicenseByCustomer(pool, customerId);
    const problem = repo.licenseProblem(license);
    if (problem) {
      metrics.inc('relay_license_rejected_total', { customer: customerId });
      throw oauthError(400, ERRORS.LICENSE_INVALID, `The license is not valid (${problem}).`);
    }

    const grant = new provider.Grant({ accountId: account.id, clientId: client.clientId });
    grant.addOIDCScope(OIDC_SCOPE);
    grant.addResourceScope(client.audience, API_SCOPE);
    const grantId = await grant.save();

    let result;
    try {
      result = await sessions.login({ account, license, clientId: client.clientId, serverId: server.id, grantId, ofk });
    } catch (error) {
      await provider.Grant.adapter.destroy(grantId);
      if (error.code === 'account_disabled') throw new errors.InvalidGrant('account disabled');
      throw error;
    }
    const { session, superseded } = result;
    metrics.inc('relay_login_total', { customer: customerId });
    if (superseded.length) metrics.inc('sessions_superseded_total', { customer: customerId }, superseded.length);

    ctx.oidc.entity('Grant', grant);
    const at = new provider.AccessToken({
      accountId: account.id,
      client,
      grantId,
      gty: RELAY_GTY,
      sid: session.id,
      expiresWithSession: false,
    });
    at.resourceServer = new provider.ResourceServer(client.audience, resourceServerInfo(client.audience));
    at.scope = API_SCOPE;
    const accessToken = await at.save();

    const rt = new provider.RefreshToken({
      accountId: account.id,
      client,
      grantId,
      gty: RELAY_GTY,
      sid: session.id,
      authTime: epoch(session.authTime),
      scope: `${OIDC_SCOPE} ${API_SCOPE}`,
      resource: client.audience,
      rotations: 0,
      expiresWithSession: false,
    });
    const refreshToken = await rt.save();

    const idToken = new provider.IdToken(
      { sub: account.id, email: account.email, email_verified: true, name: account.name, auth_time: epoch(session.authTime) },
      { ctx },
    );
    idToken.scope = OIDC_SCOPE;
    idToken.set('sid', session.id);
    idToken.set('auth_time', epoch(session.authTime));

    ctx.body = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: at.expiration,
      refresh_token: refreshToken,
      id_token: await idToken.issue({ use: 'idtoken' }),
      scope: API_SCOPE,
      credentials_version: account.credentialsVersion,
      offline_login: Boolean((await repo.findClient(pool, client.clientId))?.offlineLogin),
    };
  }

  provider.registerGrantType(PASSWORD_RELAY_GRANT, passwordRelay, ['username', 'password', 'ofk', 'end_user_ip', 'scope']);

  // ---------- refresh with server, session and license checks ----------

  async function refreshWithChecks(ctx) {
    const { client } = ctx.oidc;
    if (client.customer_id) {
      await identity.check(ctx.headers, { customerId: client.customer_id }).catch((e) => {
        throw fromIdentityError(e);
      });
    }
    const value = ctx.oidc.params.refresh_token;
    const rt = value ? await provider.RefreshToken.find(value, { ignoreExpiration: true }) : undefined;
    // Reuse of a consumed token is left to the library: it revokes the grant ('grant.revoked' below).
    if (rt && rt.clientId === client.clientId && !rt.consumed && rt.sid) {
      const session = await repo.findSession(pool, rt.sid);
      if (!session || session.status !== 'active') throw new errors.InvalidGrant('session revoked');
      const license = await repo.findLicense(pool, session.licenseId);
      const problem = repo.licenseProblem(license);
      if (problem) {
        await sessions.revoke(session.id, REVOCATION_REASONS.LICENSE_INVALID);
        throw new errors.InvalidGrant(`license not valid (${problem})`);
      }
      const account = await repo.findAccount(pool, session.accountId);
      if (!account || account.disabled) {
        await sessions.revoke(session.id, REVOCATION_REASONS.REVOKED);
        throw new errors.InvalidGrant('account disabled');
      }
    }
    await refreshTokenHandler(provider, helpers, ctx);
    metrics.inc('refresh_total', { customer: client.customer_id ?? 'none' });
  }

  provider.registerGrantType('refresh_token', refreshWithChecks, [...refreshTokenParameters, 'resource'], ['resource']);

  // Refresh-token reuse (and RFC 7009 revocation of a refresh token) revokes the grant: end the session too.
  provider.on('grant.revoked', (ctx, grantId) => {
    repo
      .findSessionByGrant(pool, grantId)
      .then((session) => session && session.status === 'active' && sessions.revoke(session.id, REVOCATION_REASONS.REVOKED))
      .catch((error) => options.log('revoking session after grant.revoked failed', error.message));
  });

  return provider;
}
