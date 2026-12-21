import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { request, startServer } from './helpers.mjs';

let ctx;
before(async () => {
  ctx = await startServer();
  await symlink(path.join(ctx.roots.base, 'outside.txt'), path.join(ctx.roots.demoAppDir, 'link.txt'));
});
after(() => ctx.stop());

test('/ serves the demo app index as HTML, uncached', async () => {
  const res = await request(ctx.port, '/');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.body, '<!doctype html><title>demo</title>');
});

test('demo app files and subfolders are served', async () => {
  assert.equal((await request(ctx.port, '/app.css')).headers['content-type'], 'text/css; charset=utf-8');
  assert.equal((await request(ctx.port, '/sub/page.html')).body, '<p>sub</p>');
  assert.equal((await request(ctx.port, '/sub/')).status, 404, 'no index.html in sub/');
});

test('the client library is served as JavaScript under /vendor/auth-client/', async () => {
  const res = await request(ctx.port, '/vendor/auth-client/index.js');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(res.body, 'export const x = 1;');
});

test('files are read on every request', async () => {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(ctx.roots.clientDir, 'index.js'), 'export const x = 2;');
  assert.equal((await request(ctx.port, '/vendor/auth-client/index.js')).body, 'export const x = 2;');
});

test('HEAD sends headers without a body', async () => {
  const res = await request(ctx.port, '/', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.body, '');
  assert.equal(Number(res.headers['content-length']), 34);
});

const ESCAPES = [
  '/../outside.txt',
  '/vendor/auth-client/../../outside.txt',
  '/vendor/auth-client/../demo-app/index.html',
  '/%2e%2e/outside.txt',
  '/vendor/auth-client/%2e%2e/%2e%2e/outside.txt',
  '/vendor/auth-client/..%2f..%2foutside.txt',
  '/vendor/auth-client/..%5c..%5coutside.txt',
  '/vendor/auth-client/..\\..\\outside.txt',
  '//etc/passwd',
  '/vendor/auth-client//etc/passwd',
  '/%2fetc%2fpasswd',
  '/index.html%00.js',
  '/%E0%A4%A',
  '/link.txt',
];

for (const rawPath of ESCAPES) {
  test(`no escape from the roots: ${rawPath}`, async () => {
    const res = await request(ctx.port, rawPath);
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.body), { error: 'not_found' });
    assert.ok(!res.body.includes('outside') && !res.body.includes('root:'));
  });
}

test('dotfiles and directories are not served', async () => {
  for (const rawPath of ['/.env', '/%2eenv', '/sub', '/vendor/auth-client/', '/vendor/auth-client']) {
    assert.equal((await request(ctx.port, rawPath)).status, 404, rawPath);
  }
});

test('non-GET requests to static paths get a JSON 404', async () => {
  const res = await request(ctx.port, '/index.html', { method: 'POST' });
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'not_found' });
});
