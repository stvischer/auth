// Spec client-library: Event bus for UI signals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/index.js';

test('on() returns an unsubscribe function', () => {
  const bus = new EventBus();
  const seen = [];
  const off = bus.on('forcedLogout', (p) => seen.push(p));
  bus.emit('forcedLogout', { reason: 'superseded' });
  off();
  bus.emit('forcedLogout', { reason: 'logout' });
  assert.deepEqual(seen, [{ reason: 'superseded' }]);
  assert.equal(bus.listenerCount('forcedLogout'), 0);
});

test('once() runs a listener exactly once; off() also removes once-listeners', () => {
  const bus = new EventBus();
  let calls = 0;
  bus.once('tokenRefreshed', () => calls++);
  bus.emit('tokenRefreshed', {});
  bus.emit('tokenRefreshed', {});
  assert.equal(calls, 1);
  const listener = () => calls++;
  bus.once('tokenRefreshed', listener);
  bus.off('tokenRefreshed', listener);
  bus.emit('tokenRefreshed', {});
  assert.equal(calls, 1);
});

test("'*' receives every event with its name", () => {
  const bus = new EventBus();
  const seen = [];
  bus.on('*', (payload, name) => seen.push([name, payload]));
  bus.emit('authenticated', { user: { sub: 'u' } });
  bus.emit('modeChanged', { mode: 'offline' });
  assert.deepEqual(seen, [
    ['authenticated', { user: { sub: 'u' } }],
    ['modeChanged', { mode: 'offline' }],
  ]);
});

test('a throwing listener does not stop the others and is reported as error', () => {
  const bus = new EventBus();
  const order = [];
  const errors = [];
  bus.on('error', (e) => errors.push(e));
  bus.on('forcedLogout', () => {
    order.push(1);
    throw new Error('boom');
  });
  bus.on('forcedLogout', () => order.push(2));
  bus.emit('forcedLogout', { reason: 'superseded' });
  assert.deepEqual(order, [1, 2]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error.message, 'boom');
  assert.equal(errors[0].event, 'forcedLogout');
});

test('a throwing error listener does not loop', () => {
  const bus = new EventBus();
  const original = console.error;
  let logged = 0;
  console.error = () => logged++;
  try {
    bus.on('error', () => {
      throw new Error('again');
    });
    bus.on('x', () => {
      throw new Error('first');
    });
    bus.emit('x');
    assert.equal(logged, 1);
  } finally {
    console.error = original;
  }
});

test('the same function can listen to two events and be removed from one', () => {
  const bus = new EventBus();
  const seen = [];
  const fn = (_p, name) => seen.push(name);
  bus.on('a', fn);
  bus.on('b', fn);
  bus.off('a', fn);
  bus.emit('a');
  bus.emit('b');
  assert.deepEqual(seen, ['b']);
});
