// Sandbox control service (design S6): the single place that sets and clears faults,
// used by the CLI and by the demo app's fault panel. It talks to the Toxiproxy
// uplinks only; it has no Docker access on purpose.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { promisify } from 'node:util';
import { customerForSlot } from '../seed-file.mjs';

const port = 3000;
const PATHS = ['license', 'backchannel', 'events'];
const FAULTS = ['cut', 'hang', 'latency'];
const TOXIC_HANG = 'sandbox-hang';
const TOXIC_LATENCY = 'sandbox-latency';

/** customer id -> Toxiproxy API base URL, from UPLINKS="a=http://uplink-a:8474,b=..." */
const uplinks = Object.fromEntries(
  (process.env.UPLINKS ?? '')
    .split(',')
    .filter(Boolean)
    .map((pair) => pair.split('=')),
);
const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean));
const LICENSE_CLI = '/repo/packages/license-server/bin/license-server.js';
const LICENSE_ACTIONS = ['show', 'suspend', 'resume', 'grace'];
const run = promisify(execFile);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function toxiproxy(customer, method, path, body) {
  const base = uplinks[customer];
  if (!base) throw new HttpError(400, `unknown customer "${customer}", expected one of ${Object.keys(uplinks).join(', ')}`);
  const r = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(3000),
  });
  if (method === 'DELETE' && r.status === 404) return null;
  if (!r.ok) throw new HttpError(502, `toxiproxy ${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

/** Active faults of one customer, in sandbox terms. */
async function describe(customer) {
  const proxies = await toxiproxy(customer, 'GET', '/proxies');
  const faults = [];
  for (const path of PATHS) {
    const proxy = proxies[path];
    if (!proxy) continue;
    if (!proxy.enabled) faults.push({ customer, path, fault: 'cut' });
    for (const toxic of proxy.toxics ?? []) {
      if (toxic.name === TOXIC_HANG) faults.push({ customer, path, fault: 'hang' });
      if (toxic.name === TOXIC_LATENCY) faults.push({ customer, path, fault: 'latency', ms: toxic.attributes.latency });
    }
  }
  return faults;
}

async function setFault({ customer, path, fault, ms }) {
  if (!PATHS.includes(path)) throw new HttpError(400, `path must be one of ${PATHS.join(', ')}`);
  if (!FAULTS.includes(fault)) throw new HttpError(400, `fault must be one of ${FAULTS.join(', ')}`);
  if (fault === 'cut') {
    await toxiproxy(customer, 'POST', `/proxies/${path}`, { enabled: false });
  } else if (fault === 'hang') {
    // timeout 0: accept the connection, pass no data, never close.
    await toxiproxy(customer, 'DELETE', `/proxies/${path}/toxics/${TOXIC_HANG}`);
    await toxiproxy(customer, 'POST', `/proxies/${path}/toxics`, { name: TOXIC_HANG, type: 'timeout', stream: 'upstream', attributes: { timeout: 0 } });
  } else {
    const latency = Number(ms);
    if (!Number.isInteger(latency) || latency < 1 || latency > 60000) throw new HttpError(400, 'latency needs ms between 1 and 60000');
    await toxiproxy(customer, 'DELETE', `/proxies/${path}/toxics/${TOXIC_LATENCY}`);
    await toxiproxy(customer, 'POST', `/proxies/${path}/toxics`, {
      name: TOXIC_LATENCY,
      type: 'latency',
      stream: 'downstream',
      attributes: { latency, jitter: 0 },
    });
  }
  return describe(customer);
}

async function heal(customer) {
  const customers = customer ? [customer] : Object.keys(uplinks);
  // POST /reset re-enables every proxy and removes every toxic of that uplink.
  for (const c of customers) await toxiproxy(c, 'POST', '/reset');
  return listAll();
}

/** Clock faults are applied by the CLI (it restarts the customer server); it records them in its state file. */
async function clockFaults() {
  try {
    const state = JSON.parse(await readFile(process.env.SANDBOX_STATE_FILE ?? '', 'utf8'));
    return Object.entries(state.clock ?? {}).map(([customer, offset]) => ({ customer, path: 'clock', fault: 'skew', offset }));
  } catch {
    return [];
  }
}

async function listAll() {
  const all = await Promise.all(Object.keys(uplinks).map(describe));
  return { faults: [...all.flat(), ...(await clockFaults())] };
}

/**
 * License actions through the license server's operator CLI (test-environment task 7.3).
 * @param {{ customer: string, action: string, value?: string }} body
 */
async function license({ customer, action, value }) {
  if (!uplinks[customer]) throw new HttpError(400, `unknown customer "${customer}", expected one of ${Object.keys(uplinks).join(', ')}`);
  if (!LICENSE_ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${LICENSE_ACTIONS.join(', ')}`);
  if (action === 'grace' && !/^\d+[smhd]?$/.test(String(value ?? ''))) throw new HttpError(400, 'grace needs a duration such as 600, 10m or 72h');
  // The license server knows the company by its UUID from the seed file, not by the slot.
  const customerId = customerForSlot(customer).id;
  const args = [LICENSE_CLI, 'license', action, customerId, ...(action === 'grace' ? [String(value)] : [])];
  try {
    const { stdout } = await run(process.execPath, args, { env: process.env, timeout: 15000 });
    const text = stdout.trim();
    return action === 'show'
      ? { license: JSON.parse(text) }
      : {
          message: text,
          license: JSON.parse((await run(process.execPath, [LICENSE_CLI, 'license', 'show', customerId], { env: process.env, timeout: 15000 })).stdout),
        };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `license CLI failed: ${(error.stderr || error.message).trim()}`);
  }
}

async function readJson(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  if (!data) return {};
  try {
    return JSON.parse(data);
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
}

http
  .createServer(async (req, res) => {
    const origin = req.headers.origin;
    const headers = { 'content-type': 'application/json', vary: 'Origin' };
    // The CLI sends no Origin. Browsers may only call from the demo app origins.
    if (origin) {
      if (!allowedOrigins.has(origin)) {
        res.writeHead(403, headers);
        return res.end(JSON.stringify({ error: 'origin_not_allowed' }));
      }
      Object.assign(headers, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, DELETE',
        'access-control-allow-headers': 'content-type',
      });
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers);
      return res.end();
    }

    const url = new URL(req.url ?? '/', 'http://control');
    try {
      let body;
      if (req.method === 'GET' && url.pathname === '/healthz') body = { ok: true };
      else if (req.method === 'GET' && url.pathname === '/faults') body = await listAll();
      else if (req.method === 'POST' && url.pathname === '/faults') body = { faults: await setFault(await readJson(req)) };
      else if (req.method === 'DELETE' && url.pathname === '/faults') body = await heal(url.searchParams.get('customer'));
      else if (req.method === 'GET' && url.pathname === '/license') body = await license({ customer: url.searchParams.get('customer'), action: 'show' });
      else if (req.method === 'POST' && url.pathname === '/license') body = await license(await readJson(req));
      else throw new HttpError(404, 'not_found');
      res.writeHead(200, headers);
      res.end(JSON.stringify(body));
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      res.writeHead(status, headers);
      res.end(JSON.stringify({ error: error.message }));
    }
  })
  .listen(port, () => console.log(`control service listening on ${port}`));
