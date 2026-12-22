import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packageName } from '../src/index.js';

test('exports its package name', () => {
  assert.equal(packageName, '@stvischer/auth-server');
});

test('drivers import no framework, only modules of this package (spec framework-drivers)', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const dir = new URL('../src/drivers/', import.meta.url);
  for (const file of await readdir(dir)) {
    // Without comments: JSDoc types such as import('node:http') load nothing.
    const source = (await readFile(new URL(file, dir), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const [, specifier] of source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(specifier.startsWith('.'), `${file} imports ${specifier}`);
    }
    assert.doesNotMatch(source, /\bimport\(/, `${file} has no dynamic import`);
  }
});
