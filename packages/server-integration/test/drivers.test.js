// Driver conformance suite (design D8 of the http-drivers change, spec framework-drivers).
// Every scenario runs once against the plain-`http` reference and once against each driver, each
// on its own auth stack and real socket, and the results must match: status, body and the
// auth-relevant headers. Values that differ by nature (codes, tokens, ports, timestamps) are
// normalised before the comparison.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { connectWs, exchange, login, mountPlainHttp, newClient, openForm, startStack, submitForm, waitFor } from './helpers.js';
import { startFakeLicenseServer } from './fake-license-server.js';
import { DRIVERS } from './driver-mounts.js';

/** Headers the spec requires to be identical (framework-drivers: "Identical responses across drivers"). */
const AUTH_HEADERS = [
  'content-type',
  'cache-control',
  'pragma',
  'location',
  'www-authenticate',
  'x-frame-options',
  'content-security-policy',
  'referrer-policy',
];

async function capture(res, stack) {
  const text = await res.text();
  const headers = {};
  for (const h of AUTH_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) headers[h] = v.replaceAll(stack.publicUrl, 'PUBLIC').replace(/([?&]code=)[^&]+/, '$1CODE');
  }
  return { status: res.status, headers, body: text.replaceAll(stack.publicUrl, 'PUBLIC') };
}

const hiddenValues = (html) => html.replace(/(name="(?:request_id|csrf)" value=")[^"]*/g, '$1X');
const jsonKeys = (text) => Object.keys(JSON.parse(text)).sort();
const post = (stack, path, body, headers) => fetch(`${stack.base}${path}`, { method: 'POST', redirect: 'manual', headers, body });
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_TYPE = { 'content-type': 'application/json' };

/**
 * The scenarios: `run(stack)` returns a captured response; `normalize` maps it to what must be equal.
 * `rawOnly` scenarios need a body nobody parsed yet and skip the `parsed` driver variants.
 * @type {{ name: string, rawOnly?: boolean, run: (stack: any) => Promise<any>, normalize?: (r: any) => any }[]}
 */
const SCENARIOS = [
  {
    name: 'GET /auth/authorize: login form with its security headers',
    run: async (stack) => {
      const client = await newClient();
      const q = new URLSearchParams({
        response_type: 'code',
        client_id: 'demo',
        redirect_uri: `${stack.publicUrl}/callback`,
        state: 's',
        code_challenge: client.challenge,
        code_challenge_method: 'S256',
      });
      return capture(await fetch(`${stack.base}/auth/authorize?${q}`), stack);
    },
    normalize: (r) => ({ ...r, body: hiddenValues(r.body) }),
  },
  {
    name: 'GET /auth/authorize: unregistered redirect address',
    run: async (stack) => capture(await fetch(`${stack.base}/auth/authorize?redirect_uri=https%3A%2F%2Fevil.example%2F`), stack),
  },
  { name: 'DELETE /auth/token: 405', run: async (stack) => capture(await fetch(`${stack.base}/auth/token`, { method: 'DELETE' }), stack) },
  {
    name: 'GET /auth/status',
    run: async (stack) => capture(await fetch(`${stack.base}/auth/status`), stack),
    normalize: (r) => ({ ...r, body: { keys: jsonKeys(r.body), mode: JSON.parse(r.body).mode } }),
  },
  { name: 'HEAD /auth/status', run: async (stack) => capture(await fetch(`${stack.base}/auth/status`, { method: 'HEAD' }), stack) },
  {
    name: 'POST /auth/token: unsupported grant_type',
    run: async (stack) => capture(await post(stack, '/auth/token', 'grant_type=password', FORM), stack),
  },
  { name: 'POST /auth/token: malformed JSON', rawOnly: true, run: async (stack) => capture(await post(stack, '/auth/token', '{nope', JSON_TYPE), stack) },
  {
    name: 'POST /auth/token: unsupported content type',
    run: async (stack) => capture(await post(stack, '/auth/token', '<grant/>', { 'content-type': 'application/xml' }), stack),
  },
  {
    name: 'POST /auth/token: body over 64 KiB',
    rawOnly: true,
    run: async (stack) => capture(await post(stack, '/auth/token', `grant_type=${'a'.repeat(70 * 1024)}`, FORM), stack),
  },
  {
    name: 'POST /auth/token: invalid authorization code',
    run: async (stack) => capture(await post(stack, '/auth/token', JSON.stringify({ grant_type: 'authorization_code', code: 'nope' }), JSON_TYPE), stack),
  },
  {
    name: 'POST /auth/offline/token: access_token missing',
    run: async (stack) => capture(await post(stack, '/auth/offline/token', '{}', JSON_TYPE), stack),
  },
  { name: 'POST /auth/logout: nothing to log out', run: async (stack) => capture(await post(stack, '/auth/logout', '', FORM), stack) },
  {
    name: 'POST /auth/backchannel-logout: forged logout token',
    run: async (stack) => capture(await post(stack, '/auth/backchannel-logout', 'logout_token=forged', FORM), stack),
  },
  {
    name: 'login form: wrong password',
    run: async (stack) => {
      const form = await openForm(stack, await newClient());
      const res = await post(
        stack,
        '/auth/authorize',
        new URLSearchParams({ request_id: form.requestId, csrf: form.csrf, username: 'alice@a.test', password: 'wrong' }).toString(),
        FORM,
      );
      return capture(res, stack);
    },
    normalize: (r) => ({ ...r, body: hiddenValues(r.body) }),
  },
  {
    name: 'login form: redirect with a code, then the token exchange',
    run: async (stack) => {
      const client = await newClient();
      const form = await openForm(stack, client);
      const res = await post(
        stack,
        '/auth/authorize',
        new URLSearchParams({ request_id: form.requestId, csrf: form.csrf, username: 'alice@a.test', password: 'sandbox' }).toString(),
        FORM,
      );
      const redirect = await capture(res, stack);
      const code = new URL(res.headers.get('location')).searchParams.get('code');
      const tokens = await exchange(stack, client, code);
      return { redirect, exchange: { status: tokens.status, keys: Object.keys(tokens.body).sort() } };
    },
  },
  {
    name: 'route guard: missing token',
    run: async (stack) => capture(await fetch(`${stack.base}/api/whoami`), stack),
    normalize: guardView,
  },
  {
    name: 'route guard: valid token hands the claims to the handler',
    run: async (stack) => {
      const res = await fetch(`${stack.base}/api/whoami`, { headers: { authorization: `Bearer ${await stack.fake.accessToken({ sid: 'G1', sub: 'g1' })}` } });
      const body = await res.json();
      return { status: res.status, claims: { sub: body.sub, sid: body.sid, hasCustomer: 'customer_id' in body, hasLicense: 'license_id' in body } };
    },
  },
  {
    name: 'route guard: revoked session',
    run: async (stack) => {
      const token = await stack.fake.accessToken({ sid: 'G2', sub: 'g2' });
      await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'G2', sub: 'g2', reason: 'superseded' });
      return capture(await fetch(`${stack.base}/api/whoami`, { headers: { authorization: `Bearer ${token}` } }), stack);
    },
    normalize: guardView,
  },
  { name: 'application route: passes through to the app', run: async (stack) => ({ status: (await fetch(`${stack.base}/elsewhere`)).status }) },
  {
    name: 'WebSocket: revocation over the back-channel closes with 4001',
    run: async (stack) => {
      const c = connectWs(stack);
      await c.auth(await stack.fake.accessToken({ sid: 'G3', sub: 'g3' }));
      await waitFor(() => c.messages.length);
      await stack.fake.sendBackchannel(`${stack.base}/auth/backchannel-logout`, { sid: 'G3', sub: 'g3', reason: 'logout' });
      const closed = await c.closed;
      return { code: closed.code, messages: c.messages };
    },
  },
];

/**
 * The guard's response as the application writes it: status, challenge and body. The application
 * (the reference mount, or a driver) chooses the remaining headers.
 */
function guardView(r) {
  return { status: r.status, challenge: r.headers['www-authenticate'], body: JSON.parse(r.body) };
}

/** Starts one stack per driver variant on a shared fake license server. */
async function startStacks(fake, variants, options = {}) {
  const stacks = {};
  for (const variant of variants) stacks[variant.name] = await startStack({ fake, mount: variant.mount, options });
  await Promise.all(Object.values(stacks).map((s) => waitFor(() => s.auth.status().issuer)));
  return stacks;
}

describe('driver conformance', () => {
  let fake;
  let stacks;
  before(async () => {
    fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    stacks = await startStacks(fake, [{ name: 'reference', mount: mountPlainHttp }, ...DRIVERS]);
  });
  after(async () => {
    for (const s of Object.values(stacks ?? {})) await s.stop({ keepFake: true });
    await fake?.close();
  });

  for (const scenario of SCENARIOS) {
    describe(scenario.name, () => {
      const normalize = scenario.normalize ?? ((r) => r);
      let expected;
      before(async () => {
        expected = normalize(await scenario.run(stacks.reference));
      });
      for (const driver of DRIVERS) {
        test(driver.name, { skip: scenario.rawOnly && driver.parsed && 'a body parser runs before the driver' }, async () => {
          assert.deepEqual(normalize(await scenario.run(stacks[driver.name])), expected);
        });
      }
    });
  }
});

describe('driver conformance: client IP ignores framework proxy settings', () => {
  let fake;
  let stacks;
  before(async () => {
    fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    // trustedProxies stays empty, the IP limit is 2: a forged X-Forwarded-For must not buy a third attempt.
    stacks = await startStacks(fake, DRIVERS, { rateLimits: { ip: { max: 2, windowSeconds: 60 }, account: { max: 10, windowSeconds: 60 } } });
  });
  after(async () => {
    for (const s of Object.values(stacks ?? {})) await s.stop({ keepFake: true });
    await fake?.close();
  });

  for (const driver of DRIVERS) {
    test(driver.name, async () => {
      const stack = stacks[driver.name];
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        const form = await openForm(stack, await newClient());
        const r = await submitForm(stack, form, `user${i}@a.test`, 'wrong', { headers: { 'x-forwarded-for': `198.51.100.${i + 1}` } });
        statuses.push(r.status);
      }
      assert.deepEqual(statuses, [401, 401, 429]);
    });
  }
});

describe('driver conformance: login works end to end', () => {
  let fake;
  let stacks;
  before(async () => {
    fake = await startFakeLicenseServer();
    fake.addAccount('alice@a.test', 'sandbox');
    stacks = await startStacks(fake, DRIVERS);
  });
  after(async () => {
    for (const s of Object.values(stacks ?? {})) await s.stop({ keepFake: true });
    await fake?.close();
  });

  for (const driver of DRIVERS) {
    test(driver.name, async () => {
      const stack = stacks[driver.name];
      const { tokens } = await login(stack);
      const res = await fetch(`${stack.base}/api/whoami`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).sid, JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString()).sid);
    });
  }
});
