// Operator actions shared by the CLI and the tests: seeding, accounts, servers, licenses.
import { transaction } from './db/index.js';
import { hashClientSecret, hashPassword } from './passwords.js';
import { REVOCATION_REASONS } from './protocol.js';
import * as repo from './repository.js';
import { createSessionService } from './sessions.js';

/**
 * Replaces `${VAR}` placeholders in every string of a JSON value.
 * @param {unknown} value
 * @param {Record<string, string | undefined>} env
 */
export function expandEnv(value, env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
      if (env[name] === undefined) throw new Error(`seed data needs the environment variable ${name}`);
      return env[name];
    });
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, env));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !k.startsWith('$'))
        .map(([k, v]) => [k, expandEnv(v, env)]),
    );
  }
  return value;
}

const toInt = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer, got ${v}`);
  return n;
};

/**
 * Seeds customers, licenses, clients and accounts. Seeding again keeps existing accounts (and their
 * password) and what the admin CLI manages: license status, expiry and lease grace period, and the
 * customer's offline login switch. Customer name, maxSessions and the client are updated from the file.
 * @param {import('./db/index.js').Pool} pool
 * @param {{ customers: any[] }} data  already expanded with expandEnv
 * @param {{ defaultLeaseGraceSeconds?: number, log?: (msg: string) => void }} [options]
 */
export async function seed(pool, data, { defaultLeaseGraceSeconds = 72 * 3600, log = () => {} } = {}) {
  if (!Array.isArray(data?.customers)) throw new Error('seed data needs a "customers" array');
  const summary = { customers: 0, accounts: 0 };
  for (const c of data.customers) {
    if (!c.id || !c.client?.clientId || !c.client?.clientSecret || !c.client?.audience) {
      throw new Error(`customer ${c.id ?? '?'} needs id, client.clientId, client.clientSecret and client.audience`);
    }
    const hashes = [];
    for (const a of c.accounts ?? []) {
      if (!(await repo.findAccountByEmail(pool, a.email))) hashes.push({ ...a, passwordHash: await hashPassword(a.password) });
    }
    await transaction(pool, async (conn) => {
      await repo.seedCustomer(conn, { id: c.id, name: c.name ?? c.id, offlineLogin: Boolean(c.client.offlineLogin) });
      await repo.seedLicense(conn, {
        id: c.license?.id ?? `${c.id}-license`,
        customerId: c.id,
        status: c.license?.status ?? 'active',
        expiresAt: c.license?.expiresAt ? new Date(c.license.expiresAt) : null,
        maxSessions: c.license?.maxSessions === undefined ? 1 : toInt(c.license.maxSessions, 'maxSessions'),
        leaseGraceSeconds:
          c.license?.leaseGracePeriodSeconds === undefined ? defaultLeaseGraceSeconds : toInt(c.license.leaseGracePeriodSeconds, 'leaseGracePeriodSeconds'),
      });
      await repo.upsertClient(conn, { ...c.client, clientSecret: hashClientSecret(c.client.clientSecret), customerId: c.id });
      for (const a of hashes) {
        await repo.upsertAccount(conn, { customerId: c.id, email: a.email, name: a.name ?? '', passwordHash: a.passwordHash });
        summary.accounts += 1;
      }
    });
    summary.customers += 1;
    log(`seeded customer ${c.id} (${hashes.length} new account(s))`);
  }
  return summary;
}

export async function addAccount(pool, { customerId, email, password, name = '' }) {
  if (!(await repo.findLicenseByCustomer(pool, customerId))) throw new Error(`unknown customer ${customerId}`);
  if (await repo.findAccountByEmail(pool, email)) throw new Error(`account ${email} already exists`);
  const passwordHash = await hashPassword(password);
  return transaction(pool, (conn) => repo.upsertAccount(conn, { customerId, email, name, passwordHash }));
}

/** Central password change: raises credentials_version, so customer servers drop their stored hash. */
export async function changePassword(pool, email, password) {
  const account = await repo.findAccountByEmail(pool, email);
  if (!account) throw new Error(`unknown account ${email}`);
  const passwordHash = await hashPassword(password);
  await transaction(pool, (conn) => repo.setPassword(conn, account.id, passwordHash));
}

export async function setAccountDisabled(pool, email, disabled) {
  const account = await repo.findAccountByEmail(pool, email);
  if (!account) throw new Error(`unknown account ${email}`);
  await transaction(pool, (conn) => repo.setAccountDisabled(conn, account.id, disabled));
  if (disabled) {
    const sessions = createSessionService({ pool });
    for (const s of await repo.activeSessionsForAccount(pool, account.id)) await sessions.revoke(s.id, REVOCATION_REASONS.REVOKED);
  }
}

/** Suspends a license and revokes all its sessions with reason `license_invalid` (spec license-validation). */
export async function suspendLicense(pool, customerId) {
  const license = await repo.findLicenseByCustomer(pool, customerId);
  if (!license) throw new Error(`unknown customer ${customerId}`);
  await repo.setLicenseStatus(pool, customerId, 'suspended');
  const revoked = await createSessionService({ pool }).revokeLicense(license.id);
  return { licenseId: license.id, revoked: revoked.length };
}

export async function resumeLicense(pool, customerId) {
  if (!(await repo.setLicenseStatus(pool, customerId, 'active'))) throw new Error(`unknown customer ${customerId}`);
}

/** Sets the expiry; an expiry in the past makes the license invalid and revokes its sessions. */
export async function setLicenseExpiry(pool, customerId, expiresAt) {
  const license = await repo.findLicenseByCustomer(pool, customerId);
  if (!license) throw new Error(`unknown customer ${customerId}`);
  await repo.setLicenseExpiry(pool, customerId, expiresAt);
  if (expiresAt && expiresAt <= new Date()) await createSessionService({ pool }).revokeLicense(license.id);
}

export async function setLeaseGrace(pool, customerId, seconds) {
  if (!(await repo.setLicenseGrace(pool, customerId, toInt(seconds, 'grace seconds')))) throw new Error(`unknown customer ${customerId}`);
}

export async function setOfflineLogin(pool, customerId, enabled) {
  await repo.setCustomerOfflineLogin(pool, customerId, enabled);
}

export const listServers = (pool, customerId) => repo.listServers(pool, customerId);

export async function setServerBlocked(pool, serverId, blocked) {
  if (!(await repo.setServerBlocked(pool, serverId.toLowerCase(), blocked))) throw new Error(`unknown server ${serverId}`);
}

export async function licenseStatus(pool, customerId) {
  const license = await repo.findLicenseByCustomer(pool, customerId);
  if (!license) throw new Error(`unknown customer ${customerId}`);
  return license;
}
