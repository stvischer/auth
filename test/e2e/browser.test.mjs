// End-to-end (task 10.7) in headless Chromium: three tabs of one browser share a session; a login
// on a second browser displaces it in every tab, and the customer server held one socket for it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { events, launchBrowser, loginInTab, openTab, tabState } from '../browser/harness.mjs';
import { skipWithoutDb, sleep, startE2E, waitFor } from './harness.mjs';

let browser;
before(async () => {
  if (!skipWithoutDb) browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
});

test('10.7 three tabs, login on a second browser: all three tabs get forcedLogout(superseded) once', { skip: skipWithoutDb, timeout: 60000 }, async () => {
  const env = await startE2E();
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const a = await openTab(first, env.customer);
    await loginInTab(a);
    const b = await openTab(first, env.customer);
    const c = await openTab(first, env.customer);
    const tabs = [a, b, c];
    for (const p of tabs) await waitFor(async () => (await tabState(p)).authenticated, { what: 'tab authenticated' });
    const sid = (await tabState(a)).sid;
    for (const p of tabs) assert.equal((await tabState(p)).sid, sid);
    await waitFor(() => env.customer.auth.internals.hub.connectionCount(sid) === 1, { what: 'socket subscribed' });
    await sleep(300);
    assert.equal(env.customer.auth.internals.hub.connectionCount(sid), 1, 'one WebSocket for the old session');

    const other = await openTab(second, env.customer);
    await loginInTab(other);
    assert.notEqual((await tabState(other)).sid, sid);

    for (const p of tabs) await waitFor(async () => (await events(p, 'forcedLogout')).length === 1, { what: 'forcedLogout in each tab' });
    await sleep(300);
    for (const p of tabs) {
      assert.deepEqual(await events(p, 'forcedLogout'), [{ reason: 'superseded', sid }]);
      assert.equal((await tabState(p)).authenticated, false);
    }
    assert.equal((await tabState(other)).authenticated, true);
  } finally {
    await first.close();
    await second.close();
    await env.stop();
  }
});
