// readBody over every body source (design D2).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { HttpError, MAX_BODY_BYTES, readBody } from '../src/http-util.js';

const stream = (...chunks) => ({ stream: Readable.from(chunks.map((c) => Buffer.from(c))) });
const rejectsWith = (promise, status, error) => assert.rejects(promise, (e) => e instanceof HttpError && e.status === status && e.error === error);

describe('readBody', () => {
  test('stream: urlencoded, JSON, empty and missing content type', async () => {
    assert.deepEqual(await readBody(stream('a=1&', 'b=two'), 'application/x-www-form-urlencoded'), { a: '1', b: 'two' });
    assert.deepEqual(await readBody(stream('{"a":1}'), 'application/json; charset=utf-8'), { a: 1 });
    assert.deepEqual(await readBody(stream(), 'application/json'), {});
    assert.deepEqual(await readBody(stream('x=1')), { x: '1' });
  });

  test('buffer: same rules as a stream', async () => {
    assert.deepEqual(await readBody({ buffer: Buffer.from('{"grant_type":"x"}') }, 'application/json'), { grant_type: 'x' });
    assert.deepEqual(await readBody({ buffer: new TextEncoder().encode('a=1') }, 'application/x-www-form-urlencoded'), { a: '1' });
  });

  test('parsed: used as it is', async () => {
    const parsed = { grant_type: 'refresh_token', nested: { a: 1 } };
    assert.equal(await readBody({ parsed }, 'text/plain'), parsed);
    assert.deepEqual(await readBody({ parsed: null }), {});
    assert.deepEqual(await readBody(null), {});
  });

  test('too large: 413 for streams and buffers', async () => {
    const big = 'a'.repeat(MAX_BODY_BYTES + 1);
    await rejectsWith(readBody(stream(big.slice(0, 40000), big.slice(40000)), 'application/x-www-form-urlencoded'), 413, 'invalid_request');
    await rejectsWith(readBody({ buffer: Buffer.from(big) }, 'application/x-www-form-urlencoded'), 413, 'invalid_request');
  });

  test('unsupported content type, bad JSON and a consumed body', async () => {
    await rejectsWith(readBody(stream('<x/>'), 'application/xml'), 415, 'invalid_request');
    await rejectsWith(readBody({ buffer: Buffer.from('<x/>') }, 'text/xml'), 415, 'invalid_request');
    await rejectsWith(readBody(stream('{nope'), 'application/json'), 400, 'invalid_request');
    await rejectsWith(readBody({ consumed: true }), 400, 'invalid_request');
  });
});
