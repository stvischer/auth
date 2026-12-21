// Client IP behind proxies and the bounded login rate limiter (security review, finding 1).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, createTrustedProxies } from '../src/http-util.js';
import { createRateLimiter } from '../src/rate-limit.js';
import { resolveOptions } from '../src/config.js';

const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });

describe('clientIp', () => {
  test('without trusted proxies X-Forwarded-For is ignored', () => {
    assert.equal(clientIp(req('203.0.113.7', '1.2.3.4')), '203.0.113.7');
    assert.equal(clientIp(req('203.0.113.7', '1.2.3.4'), createTrustedProxies([])), '203.0.113.7');
  });

  test('a client that is not a trusted proxy cannot set its address', () => {
    const trusted = createTrustedProxies(['10.0.0.0/8']);
    assert.equal(clientIp(req('203.0.113.7', '10.1.1.1'), trusted), '203.0.113.7');
  });

  test('behind a trusted proxy the rightmost untrusted hop is the client, not the spoofable leftmost one', () => {
    const trusted = createTrustedProxies(['10.0.0.0/8']);
    // The client sent "X-Forwarded-For: 1.2.3.4"; the proxy appended the real address.
    assert.equal(clientIp(req('10.0.0.2', '1.2.3.4, 198.51.100.9'), trusted), '198.51.100.9');
    // Two trusted proxies in a row.
    assert.equal(clientIp(req('10.0.0.2', '1.2.3.4, 198.51.100.9, 10.0.0.3'), trusted), '198.51.100.9');
    // Repeated headers are one list.
    assert.equal(clientIp(req('10.0.0.2', ['1.2.3.4', '198.51.100.9']), trusted), '198.51.100.9');
  });

  test('trusted proxy without the header, malformed hops, IPv4-mapped and IPv6 addresses', () => {
    const trusted = createTrustedProxies(['loopback', 'fd00::/8']);
    assert.equal(clientIp(req('::ffff:127.0.0.1'), trusted), '127.0.0.1');
    assert.equal(clientIp(req('127.0.0.1', 'not-an-ip'), trusted), '127.0.0.1');
    assert.equal(clientIp(req('127.0.0.1', '198.51.100.9, garbage'), trusted), '127.0.0.1');
    assert.equal(clientIp(req('fd00::1', '2001:db8::5'), trusted), '2001:db8::5');
    assert.equal(clientIp(req(undefined)), 'unknown');
  });

  test('trustedProxies entries are validated', () => {
    for (const bad of ['proxy.local', '10.0.0.0/33', '10.0.0.0/8/1', 'fd00::/129']) {
      assert.throws(() => createTrustedProxies([bad]), TypeError, bad);
    }
    const base = {
      serverId: '17271819-9f5c-4afb-b703-44dfafd90631',
      issuer: 'https://l.example',
      audience: 'https://c.example',
      clientId: 'c',
      clientSecret: 's',
      stateDir: '/tmp/x',
    };
    assert.throws(() => resolveOptions({ ...base, trustedProxies: ['nope'] }), /trustedProxies/);
    assert.deepEqual(resolveOptions(base).trustedProxies, []);
  });
});

describe('login rate limiter', () => {
  test('counts per key within the window and starts over after it', () => {
    let t = 0;
    const limit = createRateLimiter({ now: () => t });
    const l = { max: 2, windowSeconds: 60 };
    assert.equal(limit('a', l), true);
    assert.equal(limit('a', l), true);
    assert.equal(limit('a', l), false);
    assert.equal(limit('b', l), true);
    t = 60_000;
    assert.equal(limit('a', l), true);
  });

  test('the map stays bounded when every request brings a new key', () => {
    let t = 0;
    const limit = createRateLimiter({ maxKeys: 100, now: () => t });
    for (let i = 0; i < 10_000; i++) {
      t += 1;
      limit(`ip:${i}`, { max: 30, windowSeconds: 60 });
      assert.ok(limit.size() <= 100);
    }
  });

  test('expired windows are swept, so live ones survive a burst of new keys', () => {
    let t = 0;
    const limit = createRateLimiter({ maxKeys: 10, now: () => t });
    const l = { max: 1, windowSeconds: 60 };
    for (let i = 0; i < 9; i++) limit(`old:${i}`, { max: 1, windowSeconds: 1 });
    limit('account:alice', l);
    t = 2000; // the nine short windows have ended
    for (let i = 0; i < 9; i++) limit(`new:${i}`, { max: 1, windowSeconds: 60 });
    assert.equal(limit('account:alice', l), false, "alice's window survived");
  });
});
