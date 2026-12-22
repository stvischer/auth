#!/usr/bin/env node
// Sandbox CLI. Run from the repo root: npm run sandbox -- <command>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_PASSWORD, SEED_FILE, customerForSlot, loadSeed } from './seed-file.mjs';

const SANDBOX_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(SANDBOX_DIR, '.state');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const COMPOSE_FILE = path.join(SANDBOX_DIR, 'compose.yaml');
const COMPOSE_MULTI_FILE = path.join(SANDBOX_DIR, 'compose.multi.yaml');
const LICENSE_CLI = ['node', 'packages/license-server/bin/license-server.js'];
const VOLUMES = ['mariadb', 'redis', 'license-keys', 'customer-a-state', 'customer-b-state'];
const CLOCK_OFFSET = /^[+-]\d+[smhd]$/;
const HOSTS = ['license.localhost', 'customer-a.localhost', 'customer-b.localhost', 'control.localhost'];
const CUSTOMERS = ['a', 'b'];

class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ---------- state ----------

function loadState() {
  const defaults = { port: Number(process.env.SANDBOX_HTTP_PORT ?? 80), profile: 'fast', multi: false, licenseDown: false, clock: {} };
  if (!existsSync(STATE_FILE)) return defaults;
  return { ...defaults, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) };
}

function saveState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

const suffix = (port) => (port === 80 ? '' : `:${port}`);
const urlOf = (host, port) => `http://${host}${suffix(port)}`;

// ---------- docker compose ----------

function composeEnv(state) {
  const env = {
    ...process.env,
    SANDBOX_HTTP_PORT: String(state.port),
    SANDBOX_PORT_SUFFIX: suffix(state.port),
    SANDBOX_PROFILE: state.profile,
  };
  // Clock-skew fault: preload libfaketime in that customer server only (design S6).
  for (const id of CUSTOMERS) {
    const offset = state.clock?.[id];
    env[`SANDBOX_FAKETIME_${id.toUpperCase()}`] = offset ?? '';
    env[`SANDBOX_FAKETIME_PRELOAD_${id.toUpperCase()}`] = offset ? '/usr/local/lib/libfaketime.so.1' : '';
  }
  return env;
}

function composeFiles(state) {
  return state.multi ? ['-f', COMPOSE_FILE, '-f', COMPOSE_MULTI_FILE, '--profile', 'multi'] : ['-f', COMPOSE_FILE];
}

function compose(state, args, { capture = false, check = true } = {}) {
  const result = spawnSync('docker', ['compose', ...composeFiles(state), ...args], {
    env: composeEnv(state),
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.error) throw new CliError(`could not run docker: ${result.error.message}. Is Docker installed and running?`);
  if (check && result.status !== 0) {
    const detail = capture ? `\n${result.stderr || result.stdout}` : '';
    throw new CliError(`docker compose ${args[0]} failed (exit ${result.status})${detail}`, result.status || 1);
  }
  return result;
}

/** Containers of this project, as parsed `docker compose ps --format json` rows. */
function containers(state) {
  const out = compose(state, ['ps', '--all', '--format', 'json'], { capture: true, check: false }).stdout.trim();
  if (!out) return [];
  // Compose prints either one JSON array or one object per line, depending on version.
  return out.startsWith('[') ? JSON.parse(out) : out.split('\n').map((line) => JSON.parse(line));
}

// ---------- HTTP into the sandbox ----------
// Node on Linux doesn't resolve *.localhost, so connect to 127.0.0.1 and send the Host header.

function request(state, host, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: state.port,
        method,
        path: pathname,
        timeout: 5000,
        headers: { host: `${host}${suffix(state.port)}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function control(state, method, pathname, body) {
  let res;
  try {
    res = await request(state, 'control.localhost', method, pathname, body);
  } catch (error) {
    throw new CliError(`control service unreachable (${error.message}). Is the sandbox up?`);
  }
  if (res.status !== 200) throw new CliError(`control service: ${res.body?.error ?? res.status}`);
  return res.body;
}

// ---------- checks ----------

async function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function hostsResolve() {
  const missing = [];
  for (const host of HOSTS) {
    try {
      const { address } = await dns.lookup(host);
      if (!address.startsWith('127.') && address !== '::1') missing.push(host);
    } catch {
      missing.push(host);
    }
  }
  return missing;
}

// ---------- output ----------

function banner(state) {
  const line = '-'.repeat(72);
  console.log(`\n${line}\nAuth sandbox is up (timing profile: ${state.profile}${state.multi ? ', multi: customer A runs two instances' : ''})\n${line}`);
  console.log(`  License server   ${urlOf('license.localhost', state.port)}`);
  const seed = loadSeed();
  for (const c of seed.customers) {
    const slot = c.sandbox.toUpperCase();
    const label = `Customer ${slot}`.padEnd(16);
    console.log(`  ${label} ${urlOf(`customer-${c.sandbox}.localhost`, state.port)}   ${c.name} ${c.id}`);
  }
  console.log(`  Control service  ${urlOf('control.localhost', state.port)}`);
  console.log(`\n  Test accounts (password: ${seed.sandboxDefaultPassword})`);
  for (const c of seed.customers) {
    for (const a of c.accounts ?? []) console.log(`    ${a.email.padEnd(15)} customer ${c.sandbox.toUpperCase()} (${c.name})`);
  }
  console.log(`\n  WARNING: every password and key in the sandbox is a public test value.`);
  console.log(`  Never use them outside this sandbox.\n${line}\n`);
}

function printUnhealthy(state) {
  const bad = containers(state).filter((c) => c.Service !== 'deps' && (c.State !== 'running' || /unhealthy|starting/.test(c.Health ?? '')));
  const depsFailed = containers(state).find((c) => c.Service === 'deps' && c.ExitCode !== 0);
  if (depsFailed) bad.unshift(depsFailed);
  for (const c of bad) {
    console.error(`\n✗ ${c.Service}: ${c.State}${c.Health ? ` (${c.Health})` : ''}. Last log lines:`);
    compose(state, ['logs', '--no-color', '--tail', '30', c.Service], { check: false });
  }
}

// ---------- commands ----------

// Ports the stack listens on inside its network: the uplinks' back-channel and events proxies (8081, 8082),
// the Toxiproxy API (8474), Caddy's back-channel listener (8090) and Caddy's admin API (2019). The sandbox
// port is also used inside the network (each uplink's `license` proxy listens on it), so it must differ.
const RESERVED_PORTS = [2019, 8081, 8082, 8090, 8474];

function checkPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('--port needs a port number from 1 to 65535');
  if (RESERVED_PORTS.includes(port)) {
    throw new CliError(`port ${port} is used inside the sandbox (${RESERVED_PORTS.join(', ')} are taken). Choose another one, e.g. 8080.`);
  }
}

async function up(options) {
  const state = loadState();
  if (options.profile) {
    // --profile fast|real, optionally with multi: `--profile multi`, `--profile real,multi`.
    const parts = options.profile.split(',').map((p) => p.trim());
    const bad = parts.filter((p) => !['fast', 'real', 'multi'].includes(p));
    if (bad.length) throw new CliError(`--profile takes fast, real and/or multi, got ${bad.join(', ')}`);
    state.profile = parts.includes('real') ? 'real' : 'fast';
    state.multi = parts.includes('multi');
  }
  if (options.port) state.port = Number(options.port);
  checkPort(state.port);

  if (process.cwd().startsWith('/mnt/') || SANDBOX_DIR.startsWith('/mnt/')) {
    console.warn('! The repo is on the Windows file system (/mnt/...). File watching is slow or broken there; move it into the WSL file system.');
  }
  const proxyRunning = containers(state).some((c) => c.Service === 'proxy' && c.State === 'running');
  if (!proxyRunning && !(await portFree(state.port))) {
    throw new CliError(`port ${state.port} is already in use. Choose another one, e.g. SANDBOX_HTTP_PORT=8080 npm run sandbox -- up`);
  }
  const missing = await hostsResolve();
  if (missing.length) {
    console.log(`i ${missing.join(', ')} do not resolve on this machine. Chrome, Edge and Firefox resolve *.localhost`);
    console.log('  themselves; for other tools add this line to your hosts file:');
    console.log(`    127.0.0.1 ${HOSTS.join(' ')}`);
  }

  if (!state.multi && containers({ ...state, multi: true }).some((c) => c.Service === 'customer-a-2')) {
    // Leaving the multi profile: the second instance isn't an orphan to Compose, so remove it here.
    compose({ ...state, multi: true }, ['rm', '--stop', '--force', 'customer-a-2'], { capture: true, check: false });
  }
  saveState(state);
  console.log(`Starting the sandbox (profile ${state.profile}${state.multi ? ' + multi' : ''}, port ${state.port})...`);
  // Every Node service shares the image authsandbox-node:local. `up --build` would build it once per
  // service in parallel, and on a clean machine the builds race ("image ... already exists").
  // Build it once through one service, then start without building.
  const build = compose(state, ['build', 'deps'], { check: false });
  if (build.status !== 0) throw new CliError('building the sandbox image failed. See the output above.');
  const result = compose(state, ['up', '--detach', '--no-build', '--remove-orphans', '--wait', '--wait-timeout', '300'], { check: false });
  if (result.status !== 0) {
    printUnhealthy(state);
    throw new CliError('the sandbox did not become healthy. See the log lines above.');
  }
  if (state.licenseDown) {
    state.licenseDown = false;
    saveState(state);
  }
  seed(state);
  alignLeaseGrace(state);
  banner(state);
}

/**
 * The audiences of the seeded OAuth clients, read from the database. Empty when nothing is seeded yet
 * (or the query fails: then the normal `--if-empty` seeding decides).
 */
function seededAudiences(state) {
  const sql = 'SELECT audience FROM oauth_clients';
  const result = compose(state, ['exec', '-T', 'mariadb', 'mariadb', '-ulicense', '-pSANDBOX_ONLY_db_password', '-N', '-B', '-e', sql, 'license'], {
    capture: true,
    check: false,
  });
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : [];
}

/**
 * Seeds the seed file when the database is empty (migrations already ran at the license server's start).
 * The seeded client URIs contain the port. If the database was seeded for another port, every token
 * would fail the audience check, so the seed file is applied again (an upsert) to rewrite them.
 */
function seed(state) {
  const port = state.port === 80 ? '' : String(state.port);
  const stale = seededAudiences(state).filter((audience) => {
    try {
      return new URL(audience).port !== port;
    } catch {
      return false;
    }
  });
  if (stale.length) {
    console.log(`The sandbox data was seeded for another port (${stale.join(', ')}); now using port ${state.port}.`);
    console.log(`Applying ${SEED_FILE} again: clients are rewritten from the seed values; license settings and accounts are kept.`);
  } else {
    console.log(`Seeding the license server from ${SEED_FILE} (only if the database is empty)...`);
  }
  const args = ['exec', '-T', 'license-server', ...LICENSE_CLI, 'seed', SEED_FILE, ...(stale.length ? [] : ['--if-empty'])];
  const result = compose(state, args, { capture: true, check: false });
  if (result.status !== 0) {
    console.error(result.stderr || result.stdout);
    printLogs(state, 'license-server');
    throw new CliError('seeding failed. See the output and log lines above.');
  }
  const text = result.stdout.trim();
  if (text)
    console.log(
      text
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n'),
    );
}

const PROFILES = ['fast', 'real'];

/** The lease grace a timing profile seeds (LEASE_GRACE_PERIOD_S in sandbox/profiles/<profile>.env). */
function profileGrace(profile) {
  const match = /^LEASE_GRACE_PERIOD_S=(\d+)$/m.exec(readFileSync(path.join(SANDBOX_DIR, 'profiles', `${profile}.env`), 'utf8'));
  return match ? Number(match[1]) : null;
}

/**
 * The lease grace is stored per license at seeding, from the profile running then, and `up --profile`
 * does not change it: after switching from fast to real, leases would still last 10 minutes. A grace
 * equal to another profile's value is set to the running profile's; any other value was set on purpose
 * (`license grace`) and stays. Changed customers' servers are recreated so they fetch a lease with the
 * new grace now instead of at their next fetch (1 h with real).
 */
function alignLeaseGrace(state) {
  const want = profileGrace(state.profile);
  const others = PROFILES.filter((p) => p !== state.profile).map(profileGrace);
  const changed = [];
  for (const slot of CUSTOMERS) {
    const id = customerForSlot(slot).id;
    const shown = compose(state, ['exec', '-T', 'license-server', ...LICENSE_CLI, 'license', 'show', id], { capture: true, check: false });
    if (shown.status !== 0) continue;
    const license = JSON.parse(shown.stdout);
    const grace = license.leaseGraceSeconds ?? license.leaseGracePeriodSeconds;
    if (grace === want || !others.includes(grace)) continue;
    compose(state, ['exec', '-T', 'license-server', ...LICENSE_CLI, 'license', 'grace', id, String(want)], { capture: true });
    changed.push(slot);
  }
  if (!changed.length) return;
  const names = changed.map((slot) => `customer-${slot}`).join(', ');
  console.log(`Lease grace of ${names} set to ${want} s for the ${state.profile} profile. Restarting ${names} to fetch a lease with it...`);
  restartCustomers(state, changed);
}

function printLogs(state, service, lines = 30) {
  console.error(`\nLast ${lines} log lines of ${service}:`);
  compose(state, ['logs', '--no-color', '--tail', String(lines), service], { check: false });
}

function down() {
  compose(loadState(), ['down']);
}

async function reset(options) {
  const state = loadState();
  // Keep node_modules (the `deps` volume); drop every data volume.
  compose(state, ['down', '--remove-orphans']);
  const project = 'authsandbox';
  for (const volume of VOLUMES) {
    spawnSync('docker', ['volume', 'rm', '--force', `${project}_${volume}`], { stdio: 'inherit' });
  }
  state.licenseDown = false;
  state.clock = {};
  saveState(state);
  await up(options);
}

function logs(service) {
  compose(loadState(), ['logs', '--follow', '--tail', '100', ...(service ? [service] : [])]);
}

async function status(options) {
  const state = loadState();
  const services = containers(state)
    .filter((c) => c.Service !== 'deps')
    .map((c) => ({ service: c.Service, state: c.State, health: c.Health || null }));
  const customers = {};
  for (const id of CUSTOMERS) {
    try {
      const res = await request(state, `customer-${id}.localhost`, 'GET', '/auth/status');
      customers[id] = res.status === 200 ? res.body : { error: `HTTP ${res.status}` };
    } catch (error) {
      customers[id] = { error: error.message };
    }
  }
  let faults;
  try {
    faults = (await control(state, 'GET', '/faults')).faults;
  } catch (error) {
    faults = [{ error: error.message }];
  }
  if (state.licenseDown) faults.push({ fault: 'license-down' });
  let discoveryIssuer = null;
  try {
    const res = await request(state, 'license.localhost', 'GET', '/.well-known/openid-configuration');
    if (res.status === 200) discoveryIssuer = res.body.issuer;
  } catch {}
  const report = { profile: state.profile, multi: state.multi, port: state.port, issuer: discoveryIssuer, services, customers, faults };

  if (options.json) return console.log(JSON.stringify(report, null, 2));
  console.log(
    `Profile: ${state.profile}${state.multi ? ' + multi' : ''}   Port: ${state.port}   Issuer: ${discoveryIssuer ?? '(license server unreachable)'}\n\nServices`,
  );
  if (!services.length) console.log('  (none running; start with `npm run sandbox -- up`)');
  for (const s of services) console.log(`  ${s.service.padEnd(16)} ${s.state}${s.health ? ` (${s.health})` : ''}`);
  console.log('\nCustomer servers');
  for (const [id, s] of Object.entries(customers)) {
    if (s.error) console.log(`  customer-${id}  unreachable: ${s.error}`);
    else {
      const lease = s.lease ?? {};
      console.log(
        `  customer-${id}  mode=${s.mode}  issuer=${s.issuer ?? '-'}${s.issuer && discoveryIssuer && s.issuer !== discoveryIssuer ? ' (≠ discovery!)' : ''}`,
      );
      console.log(
        `              lease=${lease.valid ? 'valid' : 'invalid'} (${lease.status ?? 'none'}, expires ${lease.expiresAt ?? '-'})  last sync=${s.lastSync ?? '-'}  journal=${s.journalPending ?? 0}${s.offlineSince ? `  offline since ${s.offlineSince}` : ''}`,
      );
    }
  }
  console.log('\nActive faults');
  if (!faults.length) console.log('  none');
  for (const f of faults) {
    if (f.error) console.log(`  (could not read: ${f.error})`);
    else if (f.fault === 'license-down') console.log('  license server stopped');
    else if (f.path === 'clock') console.log(`  customer-${f.customer}  clock       ${f.offset}`);
    else console.log(`  customer-${f.customer}  ${f.path.padEnd(11)} ${f.fault}${f.ms ? ` ${f.ms} ms` : ''}`);
  }
}

async function fault(positionals, options) {
  const state = loadState();
  const [kind, action, ms] = positionals;
  if (kind === 'license-down') {
    compose(state, ['stop', 'license-server']);
    state.licenseDown = true;
    saveState(state);
    return console.log('License server stopped. Undo with `npm run sandbox -- heal`.');
  }
  if (kind === 'clock') {
    const offset = action;
    if (!CLOCK_OFFSET.test(offset ?? '')) throw new CliError('usage: sandbox fault clock <offset> --customer a|b   (offset like +2h, -10m, +3d)');
    if (!CUSTOMERS.includes(options.customer)) throw new CliError('--customer a|b is required');
    state.clock = { ...state.clock, [options.customer]: offset };
    saveState(state);
    restartCustomers(state, [options.customer]);
    return console.log(`customer-${options.customer}: clock ${offset} (libfaketime). Undo with \`npm run sandbox -- heal\`.`);
  }
  if (!['license', 'backchannel', 'events'].includes(kind)) {
    throw new CliError('usage: sandbox fault <license|backchannel|events> <cut|hang|latency <ms>> --customer <a|b>\n       sandbox fault license-down');
  }
  if (!CUSTOMERS.includes(options.customer)) throw new CliError('--customer a|b is required');
  const { faults } = await control(state, 'POST', '/faults', { customer: options.customer, path: kind, fault: action, ms: ms && Number(ms) });
  console.log(
    `customer-${options.customer}: ${kind} ${action}${ms ? ` ${ms} ms` : ''}. Active faults for this customer: ${faults.map((f) => `${f.path}:${f.fault}`).join(', ') || 'none'}`,
  );
}

/** Recreates customer servers so a changed clock setting (LD_PRELOAD, FAKETIME) takes effect. */
function restartCustomers(state, ids) {
  const services = ids.flatMap((id) => [`customer-${id}`, ...(id === 'a' && state.multi ? ['customer-a-2'] : [])]);
  const result = compose(state, ['up', '--detach', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', ...services], { check: false });
  if (result.status !== 0) {
    for (const service of services) printLogs(state, service);
    throw new CliError(`restarting ${services.join(', ')} failed. See the log lines above.`);
  }
}

async function heal(options) {
  const state = loadState();
  if (options.customer && !CUSTOMERS.includes(options.customer)) throw new CliError('--customer must be a or b');
  await control(state, 'DELETE', `/faults${options.customer ? `?customer=${options.customer}` : ''}`);
  if (state.licenseDown && !options.customer) {
    compose(state, ['start', 'license-server']);
    state.licenseDown = false;
    saveState(state);
  }
  const skewed = Object.keys(state.clock ?? {}).filter((id) => !options.customer || id === options.customer);
  if (skewed.length) {
    for (const id of skewed) delete state.clock[id];
    saveState(state);
    restartCustomers(state, skewed);
  }
  console.log(`Healed ${options.customer ? `customer-${options.customer}` : 'all faults'}.`);
}

async function license(positionals, options) {
  const state = loadState();
  const [action, value] = positionals;
  if (!['show', 'suspend', 'resume', 'grace'].includes(action) || (action === 'grace' && !value)) {
    throw new CliError('usage: sandbox license show|suspend|resume --customer a|b\n       sandbox license grace <duration> --customer a|b   (e.g. 10m, 72h)');
  }
  if (!CUSTOMERS.includes(options.customer)) throw new CliError('--customer a|b is required');
  const res =
    action === 'show'
      ? await control(state, 'GET', `/license?customer=${options.customer}`)
      : await control(state, 'POST', '/license', { customer: options.customer, action, value });
  if (res.message) console.log(res.message);
  const l = res.license;
  console.log(
    `customer-${options.customer}: license ${l.status}, expires ${l.expiresAt ?? 'never'}, lease grace ${l.leaseGraceSeconds ?? l.leaseGracePeriodSeconds ?? '?'} s`,
  );
}

function account(positionals, options) {
  const state = loadState();
  const [action, email] = positionals;
  if (action !== 'add' || !email) throw new CliError('usage: sandbox account add <email> --customer a|b [--password <pw>] [--name <name>]');
  if (!CUSTOMERS.includes(options.customer)) throw new CliError('--customer a|b is required');
  const password = options.password ?? DEFAULT_PASSWORD;
  const args = [
    'account',
    'add',
    email,
    '--customer',
    customerForSlot(options.customer).id,
    '--password',
    password,
    ...(options.name ? ['--name', options.name] : []),
  ];
  const result = compose(state, ['exec', '-T', 'license-server', ...LICENSE_CLI, ...args], { capture: true, check: false });
  if (result.status !== 0) throw new CliError(`account add failed: ${(result.stderr || result.stdout).trim()}`);
  console.log(`${result.stdout.trim()}\nLog in as ${email} with password "${password}" at ${urlOf(`customer-${options.customer}.localhost`, state.port)}`);
}

const HELP = `Usage: npm run sandbox -- <command> [options]

  up [--profile fast|real[,multi]] [--port N]   start the stack, wait until healthy, seed
  down                                  stop the stack, keep data
  reset [--profile ...]                 drop all data and start fresh
  status [--json]                       services, customer modes, leases, active faults
  logs [service]                        follow logs
  fault <license|backchannel|events> cut|hang|latency <ms> --customer a|b
  fault license-down                    stop the license server
  fault clock <offset> --customer a|b   skew a customer server's clock, e.g. +2h
  heal [--customer a|b]                 remove faults (and clock skew)
  license show|suspend|resume --customer a|b
  license grace <duration> --customer a|b
  account add <email> --customer a|b [--password pw] [--name n]`;

const COMMANDS = {
  up: (_p, o) => up(o),
  down: () => down(),
  reset: (_p, o) => reset(o),
  status: (_p, o) => status(o),
  logs: (p) => logs(p[0]),
  fault: (p, o) => fault(p, o),
  heal: (_p, o) => heal(o),
  license: (p, o) => license(p, o),
  account: (p, o) => account(p, o),
  help: () => console.log(HELP),
};

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: 'string' },
      port: { type: 'string' },
      customer: { type: 'string' },
      json: { type: 'boolean' },
      password: { type: 'string' },
      name: { type: 'string' },
    },
  });
  const [command = 'help', ...rest] = positionals;
  const run = COMMANDS[command];
  if (!run) throw new CliError(`unknown command "${command}"\n\n${HELP}`);
  await run(rest, values);
}

main().catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exit(error instanceof CliError ? error.code : 1);
});
