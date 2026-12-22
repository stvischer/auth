// The framework examples in the README run as written (tasks 3.2, 4.2, 5.3, 6.3 of http-drivers).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startFakeLicenseServer } from './fake-license-server.js';
import { AUDIENCE, FAST, SERVER_ID, waitFor } from './helpers.js';
import { runReadmeExample } from './readme-examples.js';

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {net.AddressInfo} */ (probe.address());
  await new Promise((r) => probe.close(r));
  return port;
}

const EXAMPLES = ['Express', 'Koa', 'Fastify', 'Hono'];

describe('README framework examples', () => {
  let fake;
  before(async () => {
    fake = await startFakeLicenseServer();
  });
  after(() => fake?.close());

  for (const title of EXAMPLES) {
    test(title, async () => {
      const port = await freePort();
      const stateDir = await mkdtemp(path.join(os.tmpdir(), 'auth-readme-'));
      const options = {
        serverId: SERVER_ID,
        issuer: fake.issuer,
        audience: AUDIENCE,
        publicUrl: `http://customer-a.localhost:${port}`,
        clientId: 'customer-a',
        clientSecret: 'secret-a',
        stateDir,
        allowInsecureLocalhost: true,
        healthCheck: FAST.healthCheck,
      };
      const { module, file } = await runReadmeExample(title, { options, port });
      const { auth, server } = module;
      try {
        if (!server.listening) await once(server, 'listening');
        const base = `http://127.0.0.1:${port}`;
        await waitFor(() => auth.status().issuer);
        assert.equal((await fetch(`${base}/auth/status`)).status, 200);
        assert.equal((await fetch(`${base}/api/whoami`)).status, 401);
        const token = await fake.accessToken({ sid: `R-${title}`, sub: 'r' });
        const res = await fetch(`${base}/api/whoami`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).sid, `R-${title}`);
        const ws = new WebSocket(`ws://127.0.0.1:${port}/auth/events`);
        await once(ws, 'open');
        ws.send(JSON.stringify({ type: 'auth', access_token: token }));
        const [data] = await once(ws, 'message');
        assert.equal(JSON.parse(String(data)).type, 'subscribed');
        ws.close();
      } finally {
        await auth.close();
        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
        await rm(file, { force: true });
        await rm(stateDir, { recursive: true, force: true });
      }
    });
  }
});
