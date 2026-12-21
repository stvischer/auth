// Shared test helpers: start the customer server on a free port with a fake auth instance,
// and send requests whose path is sent byte for byte (fetch would normalise `..`).
import http from 'node:http';
import net from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCustomerServer } from '../app.mjs';
import { createFakeAuth } from './fake-auth.mjs';

/** Creates demo-app and client folders with a few files, plus a secret file next to them. */
export async function makeRoots() {
  const base = await mkdtemp(path.join(tmpdir(), 'customer-server-'));
  const demoAppDir = path.join(base, 'demo-app');
  const clientDir = path.join(base, 'client-src');
  await mkdir(path.join(demoAppDir, 'sub'), { recursive: true });
  await mkdir(clientDir, { recursive: true });
  await writeFile(path.join(demoAppDir, 'index.html'), '<!doctype html><title>demo</title>');
  await writeFile(path.join(demoAppDir, 'app.css'), 'body{}');
  await writeFile(path.join(demoAppDir, '.env'), 'SECRET=1');
  await writeFile(path.join(demoAppDir, 'sub', 'page.html'), '<p>sub</p>');
  await writeFile(path.join(clientDir, 'index.js'), 'export const x = 1;');
  await writeFile(path.join(base, 'outside.txt'), 'outside');
  return { base, demoAppDir, clientDir, cleanup: () => rm(base, { recursive: true, force: true }) };
}

export async function startServer({ auth = createFakeAuth(), roots } = {}) {
  roots ??= await makeRoots();
  const config = { server: { instance: 'customer-a', demoAppDir: roots.demoAppDir, clientDir: roots.clientDir } };
  const server = createCustomerServer({ config, auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    auth,
    roots,
    port,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await roots.cleanup();
    },
  };
}

/** GET (or other method) with the raw path, resolving to { status, headers, body }. */
export function request(port, rawPath, { method = 'GET', headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers, signal }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Sends a WebSocket upgrade request and resolves to the status line of the answer. */
export function upgrade(port, rawPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${rawPath} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(data.split('\r\n')[0]));
    socket.on('error', reject);
  });
}

export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
