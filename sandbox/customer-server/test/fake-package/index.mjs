// Stand-in for @stvischer/auth-server in lifecycle tests. FAKE_CLOSE_HANG=1 makes close() never finish.
import { createFakeAuth } from '../fake-auth.mjs';

export async function createAuthServer(options) {
  const auth = createFakeAuth();
  console.log('fake createAuthServer', JSON.stringify({ serverId: options.serverId, audience: options.audience }));
  auth.close = () => {
    console.log('fake auth close');
    return process.env.FAKE_CLOSE_HANG === '1' ? new Promise(() => {}) : Promise.resolve();
  };
  return auth;
}
