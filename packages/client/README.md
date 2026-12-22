# @stvischer/auth-client

Client-Bibliothek für Anwendungen, die sich über einen Kunden-Server mit `@stvischer/auth-server` anmelden.

Was sie übernimmt:

- die Anmeldung mit Authorization Code + PKCE;
- Access-Tokens im Arbeitsspeicher halten und erneuern;
- die Sitzung offline fortsetzen, wenn der Lizenzserver nicht erreichbar ist;
- den WebSocket für Sitzungsereignisse halten und jede Art, wie eine Sitzung enden kann, in einen einzigen Ereignis-Bus übersetzen;
- im Browser eine gemeinsame Sitzung für alle Tabs eines Origins.

Sie hat keine Abhängigkeiten und nutzt nur `fetch`, `WebSocket` und `crypto.subtle`. Sie läuft in aktuellen Browsern und in Node.js 22.5 oder neuer, das einen globalen `WebSocket` mitbringt.

Die Bibliothek spricht **nur mit ihrem Kunden-Server** (`serverUrl`), nie mit dem Lizenzserver.

## Benutzung

```js
import { createAuthClient } from '@stvischer/auth-client';

const client = createAuthClient({
  serverUrl: 'https://app.customer-a.example', // der Kunden-Server
  clientId: 'customer-a',
  redirectUri: 'https://app.customer-a.example/callback', // Standard im Browser: `${location.origin}/`
});

// Auf der Rücksprungseite (oder bei jedem Laden der Seite):
if (client.isRedirectCallback()) {
  await client.handleRedirectCallback(); // prüft state, tauscht den Code
  history.replaceState(null, '', '/');
}
await client.ready; // eine laufende Sitzung (anderer Tab oder gespeichertes Refresh-Token) wird wiederhergestellt

if (!client.isAuthenticated) await client.login(); // leitet den Browser zum Anmeldeformular

const res = await client.fetch('/api/orders'); // hängt Authorization: Bearer … an
```

### `client.fetch(input, init)`

- **Adressen:** Relative Adressen werden gegen `serverUrl` aufgelöst. Fremde Origins werden abgelehnt, damit das Token den Kunden-Server nie verlässt.
- **Erneuerung:** Ein Token, das bald abläuft, wird vor dem Senden erneuert. Bei `401 invalid_token` wird einmal erneuert und die Anfrage einmal wiederholt.
- **Gleichzeitige Anfragen** teilen sich eine einzige Erneuerung.
- **Ohne Sitzung** wird mit `NotAuthenticated` abgelehnt, und es wird nichts gesendet.
- **Request-Body:** Er muss sich erneut senden lassen (String, `FormData`, `Blob`, …), weil die Wiederholung ihn noch einmal schickt.

### `client.logout()`

1. Beendet die Sitzung beim Kunden-Server, der die Abmeldung an den Lizenzserver weiterleitet.
2. Schließt den WebSocket und löscht die Tokens.
3. Löst in jedem Tab `loggedOut` aus.

### Node.js

In Node gibt es keine Weiterleitung. Deshalb wird eine Funktion `authorize(url)` übergeben, die das Anmeldeformular bedient und die Rücksprung-Adresse zurückgibt. `login()` erledigt dann den ganzen Ablauf und liefert die Claims des Benutzers:

```js
const client = createAuthClient({
  serverUrl, clientId, redirectUri: 'http://localhost/callback',
  authorize: async (authorizeUrl) => submitLoginFormSomehow(authorizeUrl), // → Rücksprung-Adresse mit ?code=…&state=…
});
const user = await client.login();
```

In Node liegt der Speicher standardmäßig im Arbeitsspeicher. Mit `storage` übersteht die Sitzung einen Neustart.

## Ereignisse

`client.events` bietet:

- `on(event, listener)`, das eine Funktion zum Abmelden des Listeners zurückgibt,
- `once` und `off`,
- `on('*', (payload, name) => …)` für alle Ereignisse.

Zwei Regeln gelten für alle Ereignisse:

- **Reihenfolge:** Ein Ereignis wird erst ausgelöst, wenn der Zustand des Clients schon aktualisiert ist. In einem `forcedLogout`-Listener ist `client.isAuthenticated` also bereits `false`.
- **Fehler in Listenern:** Wirft ein Listener einen Fehler, laufen die anderen trotzdem. Der Fehler wird als `error` ausgelöst.

| Ereignis | Payload | Wann |
| --- | --- | --- |
| `authenticated` | `{ user, sid }` (Claims des ID-Tokens) | Anmeldung abgeschlossen, oder eine Sitzung wurde wiederhergestellt bzw. kam aus einem anderen Tab |
| `tokenRefreshed` | `{ expiresAt }` | Access-Token erneuert (zentraler Refresh oder Offline-Erneuerung) |
| `forcedLogout` | `{ reason, sid }`. `reason` ist `superseded`, `license_invalid` oder `revoked` | Der Server hat die Sitzung beendet. Kommt über den WebSocket, ein `401 session_revoked` oder `invalid_grant` beim Refresh |
| `loggedOut` | `{ sid }` | `logout()` wurde aufgerufen, in diesem oder einem anderen Tab |
| `connection` | `{ state, code? }`. `state` ist `connecting`, `open` oder `closed` | Zustand des Sitzungs-WebSockets (nur im Leader-Tab) |
| `modeChanged` | `{ mode }`. `mode` ist `online` oder `offline` | Der Kunden-Server ist in den Offline-Modus gewechselt oder zurück |
| `reauthRequired` | `{ reason, sid }` | Eine Offline-Sitzung muss sich neu anmelden: Offline-Anmeldung nach der Wiederherstellung, oder die Sitzung ist zu alt |
| `error` | `{ error }` | Fehler, die zu keiner einzelnen Anfrage gehören, z. B. `MultiTabUnsupported` oder ein fehlgeschlagener Refresh im Hintergrund |

Fehlerklassen: `AuthError` (`code`, `description`, `status`), `NotAuthenticated`, `SessionRevoked` (`reason`), `MultiTabUnsupported`.

### Beispiele für die Oberfläche

Ein Dialog bei erzwungener Abmeldung:

```js
client.events.on('forcedLogout', ({ reason }) => {
  const text = {
    superseded: 'Sie wurden abgemeldet, weil sich Ihr Account an anderer Stelle angemeldet hat.',
    license_invalid: 'Die Lizenz Ihrer Organisation ist nicht mehr aktiv.',
  }[reason] ?? 'Ihre Sitzung wurde beendet.';
  showDialog(text, { action: 'Erneut anmelden', onAction: () => client.login() });
});

client.events.on('reauthRequired', () => {
  showDialog('Die Verbindung zum Anmeldedienst ist wieder da. Bitte melden Sie sich neu an.', {
    action: 'Anmelden', onAction: () => client.login(),
  });
});
```

Ein Hinweisbalken für den eingeschränkten Betrieb:

```js
const banner = document.querySelector('#limited-mode');
client.events.on('modeChanged', ({ mode }) => {
  banner.hidden = mode === 'online';
  banner.textContent = 'Eingeschränkter Betrieb: Der zentrale Anmeldedienst ist nicht erreichbar. Sie bleiben angemeldet; neue Anmeldungen funktionieren nur für Benutzer, die sich hier schon einmal angemeldet haben.';
});
client.events.on('connection', ({ state }) => {
  document.body.classList.toggle('events-disconnected', state === 'closed');
});
```

## Offline-Fortsetzung

Antwortet `/auth/token` mit `503 central_unavailable`, holt sich der Client ein Offline-Access-Token von `/auth/offline/token`:

1. **Nachweis:** Er legt das letzte Access-Token vor und einen Nachweis, den er mit seinem Offline-Schlüssel signiert. Der Schlüssel ist ein nicht exportierbarer ES256-Schlüssel, der bei jeder Anmeldung neu entsteht. Sein Fingerabdruck ging als `ofk` in die Authorize-Anfrage.
2. **Erneuern:** Solange der Server offline ist, erneuert der Client die Offline-Tokens laufend.
3. **Rückkehr:** Meldet der Server wieder `online` (über den WebSocket oder die Abfrage von `/auth/status`), kehrt der Client zum zentralen Refresh zurück. Die Sitzung läuft einfach weiter.
4. **Offline-Anmeldungen:** Sitzungen aus einer Offline-Anmeldung haben kein Refresh-Token. Nach der Kulanzzeit nach der Wiederherstellung antwortet der Server mit `reauth_required`, und der Client löst `reauthRequired` aus.

Ein `503 license_unavailable` (keine gültige Lizenz-Lease) lässt die Sitzung bestehen, aber die Anfrage schlägt mit `AuthError('license_unavailable')` fehl.

## Mehrere Browser-Tabs

Alle Tabs eines Origins mit derselben `clientId` teilen sich eine Sitzung:

- **Leader:**
  - Ein Tab hält die Web Lock `auth-client:<clientId>:leader`. Nur der Leader erneuert Tokens und Offline-Tokens, fragt den Modus ab und hält den WebSocket. Es gibt also eine Verbindung pro Browser.
  - Schließt der Leader-Tab, übernimmt ein anderer.
  - Antwortet der Leader nicht innerhalb von `followerTimeoutMs` (5 s) auf eine `refreshRequest`, etwa weil der Browser ihn im Hintergrund eingefroren hat, übernimmt der anfragende Tab die Lock.
- **Kanal:**
  - Die Tabs sprechen über den BroadcastChannel `auth-client:<clientId>`.
  - Neue Tokens, `authenticated`, `forcedLogout`, `loggedOut`, `modeChanged` und `reauthRequired` erreichen jeden Tab, und jeder Tab löst sie genau einmal aus.
  - Ein neuer Tab fragt nach dem Zustand (`hello`) und startet angemeldet, ohne Weiterleitung.
- **Anmeldung:**
  - `login()` wird über die Lock `auth-client:<clientId>:login` nacheinander ausgeführt.
  - Hat ein anderer Tab den Browser kurz zuvor (15 s) zum Anmeldeformular geschickt, wartet der Tab auf diese Anmeldung, statt eine zweite zu starten.
- **Speicher:**
  - Das Refresh-Token und der nicht exportierbare Offline-`CryptoKey` liegen in IndexedDB (`auth-client:<clientId>`), damit jeder Tab und ein neuer Leader sie erreichen.
  - Access-Tokens bleiben im Arbeitsspeicher und laufen nur über den BroadcastChannel.
- **Ohne Web Locks oder BroadcastChannel:** Der Browser fällt in den Einzel-Tab-Modus zurück, in dem jeder Tab eine eigene Sitzung hat. Der Client löst dann `error` mit `MultiTabUnsupported` aus.

Zwei Browser oder Browserprofile sind zwei Sitzungen: Die neuere Anmeldung verdrängt die ältere.

## Optionen

Wie diese Optionen zum Kunden-Server passen müssen, steht im [Konfigurationshandbuch](../../docs/configuration.md#5-client-stvischerauth-client).

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `serverUrl` | Pflicht | Der Kunden-Server |
| `clientId` | Pflicht | Benennt die Locks, den Kanal und die IndexedDB-Datenbank |
| `redirectUri` | Browser: `${location.origin}/` | Muss auf dem Origin des Kunden-Servers liegen oder in dessen `redirectUris` eingetragen sein |
| `storage` | IndexedDB im Browser, Arbeitsspeicher in Node | `{ get(key), set(key, value), delete(key) }`, alles asynchron. Enthält Refresh-Token, Offline-Schlüssel, Claims des Benutzers und die laufende Anmeldung |
| `authorize` | keiner | `(url) => Promise<callbackUrl>`: bedient das Anmeldeformular ohne Weiterleitung (Node, Tests) |
| `navigate` | `location.assign` | Wie `login()` weiterleitet |
| `tabs` | automatisch | `false` erzwingt den Einzel-Tab-Modus |
| `fetch`, `WebSocket` | global | Austauschbare Implementierungen |
| `sessionEvents` | `true` | WebSocket für Sitzungsereignisse öffnen |

### Timer

| Option | Standard | Was sie steuert |
| --- | --- | --- |
| `refreshSkewSeconds` | 30 | So lange vor Ablauf des Access-Tokens wird erneuert (höchstens die halbe Lebensdauer) |
| `modePollIntervalSeconds` | 15 | Abfrage von `/auth/status` im Offline-Modus (nur Leader) |
| `reconnect.baseMs` / `reconnect.maxMs` | 1000 / 30000 | Wartezeit bis zum Neuverbinden des WebSockets, mit Zufallsanteil, höchstens 30 s. Nach Close-Code 4001 wird nicht neu verbunden |
| `followerTimeoutMs` | 5000 | So lange wartet ein Follower auf das `refreshResult` des Leaders, bevor er übernimmt |
| `helloTimeoutMs` | 300 | So lange wartet ein neuer Tab beim Start auf den Zustand eines anderen Tabs |
| (fest) | 5 s | Wartezeit nach einem fehlgeschlagenen Refresh im Hintergrund |
| (fest) | 15 s / 2 min | `login()` wartet nur dann auf die Anmeldung eines anderen Tabs, wenn diese vor weniger als 15 s begann, und höchstens 2 min |

## Entwicklung

```sh
npm test                      # Node-Tests mit einem Fake-Kunden-Server
npm run test:browser          # im Wurzelverzeichnis des Repos: Mehr-Tab-Tests in Headless-Chromium (Playwright)
```

Dieses Paket steht für sich allein: Es darf nichts aus den Nachbarpaketen importieren.
