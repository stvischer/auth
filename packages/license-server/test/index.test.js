import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packageName } from '../src/index.js';

test('exports its package name', () => {
  assert.equal(packageName, '@stvischer/license-server');
});
