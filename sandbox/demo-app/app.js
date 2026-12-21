// Sandbox demo app: one auth client per tab, its state, events, API calls and a fault panel.
import { createAuthClient } from '@stvischer/auth-client';

const $ = (id) => document.getElementById(id);
const customer = /^customer-([a-z0-9]+)\./.exec(location.hostname)?.[1] ?? 'a';
const controlUrl = `${location.protocol}//${location.host.replace(/^customer-[a-z0-9]+(-\d+)?\./, 'control.')}`;
$('customer-name').textContent = `Customer ${customer.toUpperCase()}`;
document.title = `Customer ${customer.toUpperCase()} – auth sandbox`;

const client = createAuthClient({ serverUrl: location.origin, clientId: `customer-${customer}`, redirectUri: `${location.origin}/` });
window.authClient = client; // for poking around in the console

// ---------- event log ----------
const log = $('event-log');
client.events.on('*', (payload, name) => {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString();
  const shown = name === 'error' ? { error: payload?.error?.name ?? 'Error', message: payload?.error?.message } : payload;
  li.innerHTML = `<span class="muted">${time}</span> <b class="ev-${name}">${name}</b> `;
  li.append(document.createTextNode(JSON.stringify(shown)));
  log.prepend(li);
  render();
});
$('log-clear').onclick = () => (log.innerHTML = '');

// ---------- session and connection ----------
let wsState = '–';
client.events.on('connection', ({ state }) => (wsState = state));

function render() {
  const user = client.user;
  $('s-auth').textContent = client.isAuthenticated ? 'yes' : 'no';
  $('s-auth').className = client.isAuthenticated ? 'ok' : 'bad';
  $('s-user').textContent = user ? `${user.name ?? ''} <${user.email ?? '?'}>` : '–';
  $('s-sub').textContent = user?.sub ?? '–';
  $('s-sid').textContent = client.sid ?? '–';
  $('s-iss').textContent = user?.iss ?? '–';
  $('c-mode').textContent = client.mode;
  $('c-mode').className = `pill ${client.mode === 'online' ? 'ok' : 'warn'}`;
  $('offline-banner').hidden = client.mode === 'online';
  const role = client.tabRole;
  $('c-role').textContent = role;
  $('c-ws').textContent = role === 'follower' ? 'held by the leader tab' : wsState;
  $('c-ws').className = `pill ${wsState === 'open' || role === 'follower' ? 'ok' : wsState === 'closed' ? 'bad' : ''}`;
  $('b-login').disabled = client.isAuthenticated;
  $('b-logout').disabled = !client.isAuthenticated;
}

setInterval(() => {
  const exp = client.expiresAt;
  $('s-exp').textContent = exp ? `${new Date(exp).toLocaleTimeString()} (in ${Math.max(0, Math.round((exp - Date.now()) / 1000))} s)` : '–';
  render();
}, 1000);

// ---------- dialogs: forced logout, re-auth ----------
function dialog(title, text) {
  $('dlg-title').textContent = title;
  $('dlg-text').textContent = text;
  if (!$('dlg').open) $('dlg').showModal();
}
$('dlg').addEventListener('close', () => {
  if ($('dlg').returnValue === 'login') client.login();
});
client.events.on('forcedLogout', ({ reason }) => {
  const text =
    {
      superseded: 'You were signed out because your account signed in somewhere else.',
      license_invalid: 'Your organization’s license is no longer active.',
      revoked: 'Your session was ended by the server.',
    }[reason] ?? `Your session has ended (${reason}).`;
  dialog('Signed out', text);
});
client.events.on('reauthRequired', () =>
  dialog('Please sign in again', 'The connection to the central login service is back. Please sign in again to continue.'),
);

// ---------- actions ----------
async function showResponse(label, promise) {
  $('api-result').textContent = `${label} …`;
  try {
    const res = await promise;
    const text = await res.text();
    let body = text;
    try {
      body = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
    $('api-result').textContent = `${label} → ${res.status}\n${body}`;
  } catch (error) {
    $('api-result').textContent = `${label} → ${error.name}${error.code ? ` (${error.code})` : ''}: ${error.message}`;
  }
}

$('b-login').onclick = () => client.login().catch((e) => ($('api-result').textContent = `login failed: ${e.code ?? e.name}: ${e.message}`));
$('b-logout').onclick = () => client.logout();
$('b-whoami').onclick = () => showResponse('GET /api/whoami', client.fetch('/api/whoami'));
$('b-slow').onclick = () => {
  const ms = Number($('slow-ms').value);
  showResponse(`GET /api/slow?ms=${ms}`, client.fetch(`/api/slow?ms=${ms}`));
};
$('b-tab').onclick = () => window.open(location.origin + '/', '_blank');

// ---------- fault panel (control service) ----------
async function controlCall(method, path, body) {
  const res = await fetch(controlUrl + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function renderFaults(faults) {
  const mine = (faults ?? []).filter((f) => f.customer === customer || f.fault === 'license-down');
  $('fault-list').innerHTML = '';
  if (!mine.length) $('fault-list').innerHTML = '<li class="muted">no active faults</li>';
  for (const f of mine) {
    const li = document.createElement('li');
    li.textContent = f.path === 'clock' ? `clock skew ${f.offset} (read-only)` : `${f.path}: ${f.fault}${f.ms ? ` ${f.ms} ms` : ''}`;
    $('fault-list').append(li);
  }
}

async function refreshFaults() {
  try {
    renderFaults((await controlCall('GET', '/faults')).faults);
  } catch (error) {
    $('fault-list').innerHTML = `<li class="bad">control service: ${error.message}</li>`;
  }
}

async function refreshLicense() {
  try {
    const { license } = await controlCall('GET', `/license?customer=${customer}`);
    $('l-status').textContent = `license ${license.status}, lease grace ${license.leaseGraceSeconds ?? '?'} s`;
  } catch (error) {
    $('l-status').textContent = `license: ${error.message}`;
  }
}

$('f-set').onclick = async () => {
  try {
    const { faults } = await controlCall('POST', '/faults', { customer, path: $('f-path').value, fault: $('f-kind').value, ms: Number($('f-ms').value) });
    renderFaults(faults);
  } catch (error) {
    alert(error.message);
  }
};
$('f-clear').onclick = async () => renderFaults((await controlCall('DELETE', `/faults?customer=${customer}`)).faults);
const licenseAction = (action, value) => async () => {
  try {
    const res = await controlCall('POST', '/license', { customer, action, value });
    $('l-status').textContent = res.message;
  } catch (error) {
    $('l-status').textContent = error.message;
  }
};
$('l-suspend').onclick = licenseAction('suspend');
$('l-resume').onclick = licenseAction('resume');
$('l-grace-set').onclick = () => licenseAction('grace', $('l-grace').value)();

refreshFaults();
refreshLicense();
setInterval(refreshFaults, 5000);

// ---------- startup ----------
try {
  if (client.isRedirectCallback()) {
    await client.handleRedirectCallback();
    history.replaceState(null, '', '/');
  }
} catch (error) {
  $('api-result').textContent = `login failed: ${error.code ?? error.name}: ${error.description ?? error.message}`;
  history.replaceState(null, '', '/');
}
await client.ready;
render();
