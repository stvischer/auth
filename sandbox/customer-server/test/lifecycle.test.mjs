// Runs the real entry point (server.mjs) with the fake package, to check start-up and shutdown.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const REGISTER = path.join(HERE, 'fake-package', 'register.mjs');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startEntryPoint(extraEnv = {}) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'customer-server-state-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', REGISTER, SERVER], {
    env: {
      PATH: process.env.PATH,
      SERVER_ID: '7f1d2c3b-0000-4000-8000-00000000000a',
      ISSUER_URL: 'http://license.localhost',
      PUBLIC_URL: 'http://customer-a.localhost',
      CLIENT_ID: 'customer-a',
      CLIENT_SECRET: 'SANDBOX_ONLY_secret_value',
      INSTANCE: 'customer-a',
      STATE_DIR: stateDir,
      PORT: String(port),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const deadline = Date.now() + 5000;
  while (!output.includes(`listening on ${port}`)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server did not start:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { child, port, exited, output: () => output, cleanup: () => rm(stateDir, { recursive: true, force: true }) };
}

test('starts with the package, logs masked config, and shuts down cleanly on SIGTERM', async () => {
  const run = await startEntryPoint();
  try {
    const res = await fetch(`http://127.0.0.1:${run.port}/healthz`);
    assert.equal(res.status, 200);
    assert.match(run.output(), /fake createAuthServer \{"serverId":"7f1d2c3b-0000-4000-8000-00000000000a","audience":"http:\/\/customer-a.localhost"\}/);
    assert.ok(!run.output().includes('SANDBOX_ONLY_secret_value'), 'client secret must not be logged');

    const started = Date.now();
    run.child.kill('SIGTERM');
    assert.equal(await run.exited, 0);
    assert.ok(Date.now() - started < 3000);
    assert.match(run.output(), /fake auth close/);
  } finally {
    run.child.kill('SIGKILL');
    await run.cleanup();
  }
});

test('a hanging auth.close() is cut off after 3 seconds', async () => {
  const run = await startEntryPoint({ FAKE_CLOSE_HANG: '1' });
  try {
    const started = Date.now();
    run.child.kill('SIGTERM');
    assert.equal(await run.exited, 1);
    const took = Date.now() - started;
    assert.ok(took >= 2900 && took < 4500, `took ${took} ms`);
    assert.match(run.output(), /shutdown took longer than 3000 ms/);
  } finally {
    run.child.kill('SIGKILL');
    await run.cleanup();
  }
});
