# @stvischer/auth-server

Integration für den Webserver eines Kunden. Das Paket übernimmt diese Aufgaben:

- es zeigt das Anmeldeformular;
- es leitet Anmeldungen und Token-Erneuerungen mit den Client-Zugangsdaten des Kunden an den Lizenzserver weiter;
- es prüft Access-Tokens bei API-Anfragen;
- es empfängt Back-Channel-Logouts und schickt sie über einen WebSocket für Sitzungsereignisse an die Browser;
- es hält die Benutzer arbeitsfähig, während der Lizenzserver nicht erreichbar ist (Offline-Betrieb).

Anwendungen verwenden `@stvischer/auth-client` gegen diesen Server. Das Protokoll steht in [`docs/protocol.md`](../../docs/protocol.md).

Voraussetzungen:

- Node.js 22.5 oder neuer. Für den Offline-Passwortspeicher nutzt das Paket das eingebaute `node:sqlite`.
- Redis ist optional. Es wird gebraucht, wenn mehrere Instanzen hinter einem Load-Balancer laufen.
- Der Kern arbeitet mit reinem Node-`http` und hängt von keinem Framework ab.

## Benutzung

```js
import http from 'node:http';
import { createAuthServer } from '@stvischer/auth-server';

const auth = await createAuthServer({
  serverId: process.env.SERVER_ID, // UUID dieses Kunden-Servers, aus seiner .env
  issuer: 'https://license.example.com',
  audience: 'https://app.customer-a.example',
  clientId: 'customer-a',
  clientSecret: process.env.CLIENT_SECRET,
  stateDir: '/var/lib/customer-a/auth',
  offlineLogin: true,
  offlineStoreKey: process.env.OFFLINE_STORE_KEY,
  trustedProxies: ['10.0.0.0/8'], // der eigene Reverse-Proxy
});

const server = http.createServer(async (req, res) => {
  if (await auth.handle(req, res)) return; // /auth/*-Endpunkte
  if (req.url.startsWith('/api/')) {
    const result = await auth.verifyRequest(req);
    if (!result.ok) {
      res.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
      return res.end(JSON.stringify(result.body)); // 401 invalid_token | session_revoked, unverändert weitergeben
    }
    // result.claims: sub, sid, customer_id, license_id, …
  }
  // …
});
auth.attach(server, { path: '/auth/events' }); // WebSocket für Sitzungsereignisse
server.listen(8080);
process.on('SIGTERM', async () => {
  await auth.close();
  server.close();
});
```

Der Kunden-Server der Sandbox ([`sandbox/customer-server/`](../../sandbox/customer-server/)) ist das Referenzbeispiel:

- `app.mjs`: Routing
- `server.mjs`: Start und Herunterfahren
- `config.mjs`: Umgebungsvariablen in Optionen übersetzen

API:

| Funktion | Bedeutung |
| --- | --- |
| `handle(req, res)` | Liefert `true` für die Routen, die das Paket selbst bedient |
| `verifyRequest(req)` | Prüft das Access-Token einer API-Anfrage |
| `attach(server, { path })` | Hängt den WebSocket für Sitzungsereignisse an den Server |
| `status()` | Der Inhalt von `/auth/status` |
| `mode` | `online` oder `offline` |
| `close()` | Herunterfahren |

### Endpunkte

| Route | Zweck |
| --- | --- |
| `GET/POST /auth/authorize` | Anmeldeformular (PKCE S256, `state`, `ofk`). Online wird an den Lizenzserver weitergeleitet, offline gegen den lokalen Passwortspeicher geprüft |
| `POST /auth/token` | Code-Austausch, und Refresh mit Weiterleitung an den Lizenzserver. Offline lautet die Antwort `503 central_unavailable` |
| `POST /auth/offline/token` | Offline-Fortsetzung mit einem Nachweis über den Offline-Schlüssel des Clients |
| `POST /auth/logout` | Abmeldung. Online wird sie an den Lizenzserver weitergeleitet, offline ins Journal geschrieben |
| `GET /auth/status` | Modus, Lease, letzte Synchronisation und Zustand |
| `POST /auth/backchannel-logout` | Logout-Tokens vom Lizenzserver |
| `GET /auth/events` | WebSocket für Sitzungsereignisse: `auth`, `subscribed`, `session.revoked` (Close-Code 4001), `mode`, `reauth_required` |

### Client-IP hinter einem Reverse-Proxy

Das Rate-Limit pro IP-Adresse und die an den Lizenzserver gemeldete Benutzer-IP beruhen auf der Adresse des Benutzers.

- **Mit `trustedProxies`:** `X-Forwarded-For` wird nur gelesen, wenn die Verbindung von einem der aufgeführten Proxys kommt. Erlaubt sind IP-Adressen, CIDR-Bereiche und `loopback`. Die Kette wird dann von rechts gelesen, und der erste nicht vertrauenswürdige Eintrag gilt als Benutzeradresse.
- **Ohne `trustedProxies`:** Es zählt die Adresse der Verbindung. Ein Benutzer kann sich also keine eigene Adresse ausdenken, um dem Rate-Limit zu entgehen.
- Läuft der Server hinter einem Reverse-Proxy, **muss** `trustedProxies` gesetzt werden. Sonst teilen sich alle Benutzer das Rate-Limit des Proxys. Ein ignorierter Header wird einmal im Log gemeldet.

## Offline-Betrieb

Ein Circuit-Breaker prüft den Lizenzserver regelmäßig:

- Nach `failuresToOffline` fehlgeschlagenen Prüfungen wechselt der Server in den Modus **offline** und teilt das den Clients mit (Nachricht `mode`).
- Nach `successesToOnline` erfolgreichen Prüfungen wechselt er zurück.

Im Offline-Modus gilt:

- **Fortsetzung:**
  - Bestehende Sitzungen laufen weiter. `/auth/offline/token` stellt kurzlebige Tokens aus, die dieser Server signiert, auf Grundlage des letzten zentralen Access-Tokens.
  - Der Client muss dafür einen Nachweis mit dem nicht exportierbaren Schlüssel unterschreiben, der an die Sitzung gebunden ist (`ofk`). Ein gestohlenes Token allein nützt deshalb nichts.
  - Eine Sitzung darf höchstens `offlineSessionMaxAgeSeconds` nach ihrer Anmeldung weiterlaufen.
- **Offline-Anmeldung** (`offlineLogin: true`):
  - Benutzer, die sich **schon einmal online an diesem Server angemeldet haben**, können sich mit ihrem Passwort anmelden.
  - Das Passwort wird gegen den lokalen Passwortspeicher geprüft: argon2id mit eigenem Salt pro Eintrag, verschlüsselt mit AES-256-GCM unter einem Schlüssel, der aus `offlineStoreKey` abgeleitet ist, und gebunden an die UUID dieses Servers und das `sub` des Benutzers.
  - Der Speicher enthält nur Benutzer, die mit diesem Server verknüpft sind. Deaktivierte Accounts und geänderte Passwörter kommen über den Account-Sync an.
  - Eine Offline-Anmeldung verdrängt die anderen bekannten Sitzungen des Benutzers auf diesem Server.
- **Lizenz-Lease:** Ohne gültige, signierte Lease geht offline nichts. Läuft die Lease ab, schlagen Offline-Tokens und Offline-Anmeldungen mit `503 license_unavailable` fehl. Die Kulanzzeit wird pro Lizenz festgelegt.
- **Journal:**
  - Offline-Anmeldungen, Verdrängungen und Abmeldungen werden mitgeschrieben.
  - Nach der Wiederherstellung werden sie zum Lizenzserver hochgeladen. Er wendet „letzte Anmeldung gewinnt“ an und kann den Server anweisen, Offline-Sitzungen zu beenden.
  - Fortgesetzte Sitzungen kehren zum zentralen Refresh zurück.
  - Sitzungen aus einer Offline-Anmeldung bekommen nach `reauthGraceSeconds` `reauth_required`.

**Sicherheitsabwägungen**

- **Offline-Anmeldung bedeutet: Passwort-Prüfwerte liegen auf dem Kunden-Server.**
  - Sie sind verschlüsselt und an den Server gebunden. Wer aber den Server und seinen `offlineStoreKey` übernimmt, kann sie offline durchprobieren.
  - `offlineLogin` deshalb ausgeschaltet lassen, solange der Kunde keine Anmeldungen während eines Ausfalls braucht. Beim Ausschalten werden die gespeicherten Einträge beim nächsten Start gelöscht.
  - Der `offlineStoreKey` wird nur per HKDF in den Schlüssel umgewandelt, also nicht gestreckt. Er muss deshalb ein langer Zufallswert sein: mindestens 32 Zufallsbytes, z. B. `openssl rand -hex 32`.
- **Die Einzelsitzung gilt offline nur für diesen Server.** Der Lizenzserver sieht Offline-Anmeldungen erst, wenn das Journal ankommt; dann gewinnt die neueste Anmeldung.
- **Kulanzzeit der Lease:** Sie begrenzt, wie lange ein Server ohne Lizenzserver arbeiten darf. Sie sollte so kurz sein, wie der Betrieb es erlaubt.

### Adapter für den Passwortspeicher

Standard ist SQLite im `stateDir`. Für eine eigene Datenbank wird `credentialStore` mit dieser Form übergeben (alle Methoden asynchron):
`get(sub)`, `getByEmail(email)`, `put(record)`, `delete(sub)`, `deleteAll()`, `list()`, `getMeta(key)`, `setMeta(key, value)` und `close()`. Einträge sind undurchsichtig: Ihre Felder werden so gespeichert, wie sie übergeben werden.

### Mehrere Instanzen

Alle Instanzen brauchen:

- dieselbe `SERVER_ID`,
- dieselben Client-Zugangsdaten,
- denselben Inhalt von `stateDir` (Schlüssel und Passwortspeicher),
- dieselbe `redisUrl`.

Redis trägt die Sperrliste, die Sperrzeitpunkte der Offline-Anmeldungen, die Autorisierungscodes und die Verteilung der WebSocket-Nachrichten. So erreicht ein Back-Channel-Logout an einer Instanz die WebSockets auf allen Instanzen.

## Optionen

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `serverId` | Pflicht | UUID dieses Servers (`SERVER_ID`). Wird bei jedem Aufruf als `X-Server-Id` mitgeschickt |
| `issuer` | Pflicht | Adresse des Lizenzservers |
| `audience` | Pflicht | Audience dieses Kunden beim Lizenzserver |
| `clientId`, `clientSecret` | Pflicht | Client-Zugangsdaten beim Lizenzserver |
| `stateDir` | Pflicht | Offline-Signaturschlüssel, JWKS-Cache, Lease, Laufzeitzustand, Passwortspeicher |
| `publicUrl` | `audience` | Öffentliche Adresse dieses Servers: Issuer der Offline-Tokens und `htu` der Offline-Nachweise |
| `redirectUris` | `[]` | Weitere Redirect-URIs neben denen auf dem Origin von `publicUrl` |
| `offlineLogin` | `false` | Bei Online-Anmeldungen Prüfwerte speichern und Offline-Anmeldungen erlauben |
| `offlineStoreKey` | Pflicht mit `offlineLogin` | Mindestens 16 Zeichen, empfohlen 32 Zufallsbytes. Nicht im `stateDir` ablegen |
| `credentialStore` | SQLite | Eigener Adapter (siehe oben) |
| `redisUrl` | keiner | Gemeinsamer Zustand für mehrere Instanzen |
| `rateLimits` | Account 10/min, IP 30/min | Rate-Limits des Anmeldeformulars (Offline-Anmeldungen eingeschlossen) |
| `trustedProxies` | `[]` | Reverse-Proxys, deren `X-Forwarded-For` geglaubt wird: IP-Adressen, CIDR-Bereiche (`10.0.0.0/8`) oder `loopback`. Siehe [Client-IP](#client-ip-hinter-einem-reverse-proxy) |
| `loginForm` | | Gestaltung des Formulars: `{ title, css, logoUrl }` |
| `allowInsecureLocalhost` | `false` | Nur für die Entwicklung: `http://` auf `*.localhost` erlauben. Schreibt eine Warnung ins Log |
| `log`, `fetch` | Konsole, global | Hooks |

### Timer

| Option | Standard | Was sie steuert |
| --- | --- | --- |
| `accessTokenTtlSeconds` | 300 | Lebensdauer des Access-Tokens beim Lizenzserver. Bestimmt, wie lange Widerrufe aufbewahrt werden |
| `offlineTokenTtlSeconds` | 900 | Lebensdauer der Offline-Access-Tokens |
| `leaseFetchIntervalSeconds` | 3600 | Erneuerung der Lease im Online-Betrieb |
| `accountSyncIntervalSeconds` | = Lease-Intervall | Account-Sync im Online-Betrieb |
| `healthCheck.intervalSeconds` | 15 | Zustandsprüfung des Lizenzservers |
| `healthCheck.failuresToOffline` / `successesToOnline` | 3 / 2 | Hysterese des Moduswechsels |
| `healthCheck.timeoutMs` | 5000 | Timeout einer einzelnen Zustandsprüfung |
| `offlineSessionMaxAgeSeconds` | 43200 (12 h) | Wie lange nach ihrer Anmeldung eine Sitzung offline weiterlaufen darf |
| `reauthGraceSeconds` | 600 | Wie lange Sitzungen aus einer Offline-Anmeldung nach der Wiederherstellung weiterlaufen, bevor `reauth_required` kommt |
| `leewaySeconds` | 30 | Toleranz für Uhrzeitabweichungen bei der Tokenprüfung |
| `jwksRefetchMinIntervalSeconds` | 30 | Mindestabstand zwischen JWKS-Abrufen bei unbekannter `kid` |
| `authorizationCodeTtlSeconds` | 60 | Lebensdauer der Autorisierungscodes |
| `webSocket.intervalSeconds` / `authTimeoutSeconds` | 30 / 10 | Ping-Intervall (zwei verpasste Pongs schließen den Socket) und Frist für die `auth`-Nachricht |

Zeitangaben dürfen Bruchteile sein. Die Tests nutzen das, um Timer im Millisekundenbereich laufen zu lassen.

## Entwicklung

```sh
npm test   # Redis-Tests brauchen TEST_REDIS_URL; sonst werden sie übersprungen
```

Die Tests laufen gegen eine Protokoll-Attrappe des Lizenzservers (`test/fake-license-server.js`). Die Contract- und E2E-Tests im Wurzelverzeichnis des Repos laufen gegen den echten.

Dieses Paket steht für sich allein: Es darf nichts aus den Nachbarpaketen importieren.
