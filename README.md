# Zentrale Anmeldung mit Einzelsitzung

Dieses Monorepo enthält einen zentralen Lizenzserver und zwei Bibliotheken. Zusammen geben sie den Anwendungen aller Kunden eine gemeinsame Anmeldung, bei der **jeder Account nur eine aktive Sitzung** hat: Meldet sich ein Benutzer irgendwo neu an, wird seine ältere Sitzung sofort beendet. Fällt der zentrale Server aus, können die Benutzer trotzdem weiterarbeiten.

| Paket | Läuft auf | Aufgabe |
| --- | --- | --- |
| [`@stvischer/license-server`](packages/license-server) | zentralem Host | OAuth-2.0-/OpenID-Provider (auf Basis von `oidc-provider`) mit Lizenzen, Einzelsitzung, Back-Channel-Logout, Leases und Account-Sync |
| [`@stvischer/auth-server`](packages/server-integration) | dem Webserver jedes Kunden | Anmeldeformular, Weiterleitung an den Lizenzserver, Tokenprüfung, WebSocket für Sitzungsereignisse, Offline-Betrieb |
| [`@stvischer/auth-client`](packages/client) | Browser-Anwendungen (SPAs) und Node | PKCE-Anmeldung, Token-Erneuerung, Offline-Fortsetzung, Ereignisse bei erzwungener Abmeldung, gemeinsame Sitzung über alle Tabs |

Weitere Unterlagen:

- Jede Einstellung aller drei Pakete, die Werte, die zusammenpassen müssen, und Beispielkonfigurationen stehen im [Konfigurationshandbuch](docs/configuration.md).
- Das Protokoll zwischen den Paketen (Header, Grants, Claims, Nachrichten, Fehlercodes) steht in [`docs/protocol.md`](docs/protocol.md).
- Die fachlichen Anforderungen stehen in [`openspec/specs`](openspec/specs).
- Das Design mit seinen Entscheidungen D1–D13 steht in [`design.md`](openspec/changes/archive/2026-12-21-add-central-auth-single-session/design.md).

Die READMEs der Pakete beschreiben ihre API und Optionen, das [Konfigurationshandbuch](docs/configuration.md) die gesamte Konfiguration. Diese Datei erklärt das Zusammenspiel.

> **Status: Alpha (`0.1.0-alpha.2`).** Gedacht für einen Pilotbetrieb mit wenigen Kunden. Schnittstellen und Datenbankschema können sich bis 1.0 noch ändern. Die bekannten Einschränkungen stehen [am Ende](#bekannte-einschränkungen).

## Inhalt

- [Funktionsweise](#funktionsweise)
- [Installation](#installation)
- [Benutzung](#benutzung)
- [Offline-Betrieb konfigurieren](#offline-betrieb-konfigurieren)
- [Betrieb und Überwachung](#betrieb-und-überwachung)
- [Bekannte Einschränkungen](#bekannte-einschränkungen)
- [Ausprobieren in der Sandbox](#ausprobieren-in-der-sandbox)
- [Entwicklung](#entwicklung)

## Funktionsweise

### Die drei Beteiligten

```text
Browser-Tabs (auth-client)  ──PKCE, /auth/*──────────►  Kunden-Server (auth-server)  ──Relay-Grant, X-Server-Id──►  Lizenzserver
  Leader: Refresh,          ◄──session.revoked, mode──     Anmeldeformular,             ◄──Back-Channel-Logout──────    oidc-provider,
  WebSocket, Modusabfrage        (WebSocket)                Tokenprüfung, Sperrliste,       (signiert, aus Outbox)       Sitzungen in SQL-DB,
  übrige Tabs: BroadcastChannel                             offline: Lease, lokaler                                      Leases, Account-Sync
                                                            Passwortspeicher, Journal
```

- **Lizenzserver.** Er läuft einmal zentral und kennt alle Kunden, ihre Lizenzen, Accounts und Sitzungen in einer SQL-Datenbank (MariaDB, MySQL, PostgreSQL oder SQLite). Er stellt alle Tokens aus und entscheidet, welche Sitzung gültig ist.
- **Kunden-Server.** Das ist der Webserver eines Kunden, in den `@stvischer/auth-server` eingebunden ist. Er zeigt das Anmeldeformular, prüft Tokens bei API-Aufrufen und hält die WebSocket-Verbindung zu den Browsern. Jeder Kunden-Server hat eine feste UUID (`SERVER_ID`), mit der er sich beim Lizenzserver ausweist.
- **Client.** Die Anwendung im Browser (oder ein Node-Programm) verwendet `@stvischer/auth-client`. Er spricht **nur mit seinem Kunden-Server, nie direkt mit dem Lizenzserver**.

### Anmeldung

1. Die Anwendung ruft `client.login()` auf. Der Client erzeugt einen PKCE-Code-Verifier, einen `state` und ein neues Schlüsselpaar für den Offline-Fall, dessen privater Schlüssel nicht exportierbar ist. Den Fingerabdruck des öffentlichen Schlüssels schickt er als `ofk` mit. Dann leitet er den Browser zu `/auth/authorize` auf dem Kunden-Server weiter.
2. Der Kunden-Server zeigt das Anmeldeformular. Der Benutzer gibt E-Mail und Passwort ein.
3. Der Kunden-Server leitet die Zugangsdaten mit dem **Password-Relay-Grant** an den Lizenzserver weiter. Er weist sich dabei mit den Client-Zugangsdaten des Kunden (HTTP Basic) und seiner UUID (`X-Server-Id`) aus und meldet die IP-Adresse des Benutzers für das Rate-Limit.
4. Der Lizenzserver prüft Account, Kunde, Lizenz und Rate-Limits. Er setzt die **Einzelsitzung** durch (siehe unten) und gibt ein Access-Token (ES256-JWT, standardmäßig 5 Minuten gültig), ein ID-Token und ein Refresh-Token zurück.
5. Der Kunden-Server leitet den Browser mit einem kurzlebigen Autorisierungscode zurück. Der Client tauscht den Code an `/auth/token` gegen die Tokens.
6. Ist der Offline-Login für diesen Kunden eingeschaltet, speichert der Kunden-Server bei diesem Schritt einen verschlüsselten Passwort-Prüfwert. Damit kann sich der Benutzer später auch bei einem Ausfall anmelden.
7. Der Client öffnet den WebSocket `/auth/events` und meldet die Sitzung dort an.

Danach hängt `client.fetch()` das Access-Token an jede API-Anfrage. Der Kunden-Server prüft es mit `verifyRequest()` anhand der öffentlichen Schlüssel (JWKS) des Lizenzservers und seiner Sperrliste.

### Einzelsitzung: die neue Anmeldung verdrängt die alte

1. Bei jeder Anmeldung sperrt der Lizenzserver die Zeile des Accounts in der Datenbank (`SELECT … FOR UPDATE`). In derselben Transaktion beendet er alle älteren Sitzungen über `maxSessions` der Lizenz hinaus (Standard 1, Grund `superseded`) und legt die neue an.
2. Jede beendete Sitzung kommt in eine **transaktionale Outbox**. Ein Worker schickt daraus ein signiertes Logout-Token an den Kunden-Server der alten Sitzung. Bei Fehlern wiederholt er mit wachsenden Abständen und löst nach mehreren Fehlversuchen einen Alarm aus.
3. Der Kunden-Server trägt die Sitzung in seine Sperrliste ein und schickt über den WebSocket `session.revoked` an den alten Browser.
4. Der alte Browser meldet etwa eine Sekunde nach der neuen Anmeldung `forcedLogout` mit dem Grund `superseded`.

Ist der WebSocket gerade getrennt, wird die Abmeldung trotzdem wirksam: Der nächste API-Aufruf bekommt `401 session_revoked`, der nächste Refresh `invalid_grant`. Beides löst dasselbe Ereignis aus.

Das funktioniert **über Kundengrenzen hinweg**, weil alle Sitzungen beim Lizenzserver liegen. Ein Account gehört aber immer zu genau einem Kunden.

### Token-Erneuerung und Lizenzprüfung

- **Refresh:** Der Client erneuert das Access-Token kurz vor Ablauf über `/auth/token`. Der Kunden-Server leitet den Refresh an den Lizenzserver weiter. Refresh-Tokens werden bei jeder Erneuerung ausgetauscht. Taucht ein altes Refresh-Token noch einmal auf, ist es vermutlich gestohlen: Der Lizenzserver beendet dann die ganze Sitzung (Grund `revoked`).
- **Lizenzprüfung:** Bei jeder Anmeldung und jedem Refresh prüft der Lizenzserver Account, Kunde und Lizenz. Ist die Lizenz gesperrt oder abgelaufen, gibt es `license_invalid`, und beim Refresh wird die Sitzung beendet.
- **Lizenz sperren:** Wird die Lizenz eines Kunden gesperrt (`license suspend`), werden alle seine Sitzungen sofort beendet, mit `forcedLogout` und dem Grund `license_invalid`.

### Mehrere Tabs

Alle Tabs eines Browsers für dieselbe Anwendung teilen sich eine Sitzung:

- Ein Tab ist **Leader** (über eine Web Lock). Nur er erneuert Tokens, hält den einzigen WebSocket und fragt den Modus ab.
- Die anderen Tabs bekommen Tokens und Ereignisse über einen BroadcastChannel. Jedes Ereignis kommt in jedem Tab genau einmal an.
- Schließt der Leader oder reagiert er nicht mehr (z. B. weil der Browser einen Hintergrund-Tab eingefroren hat), übernimmt ein anderer Tab.
- Ein neuer Tab ist sofort angemeldet, ohne Weiterleitung.

Zwei verschiedene Browser oder Browserprofile sind dagegen zwei Sitzungen. Dort verdrängt die neuere Anmeldung die ältere.

### Offline-Betrieb

Der Kunden-Server prüft regelmäßig (Standard: alle 15 s), ob der Lizenzserver erreichbar ist. Nach 3 Fehlschlägen wechselt er in den **Offline-Modus**, nach 2 Erfolgen zurück. Den Wechsel meldet er allen Browsern (`modeChanged`).

Im Offline-Modus gilt:

- **Laufende Sitzungen gehen weiter.** Weil kein zentraler Refresh möglich ist, stellt der Kunden-Server selbst kurzlebige Offline-Tokens aus (Standard 15 min). Der Client muss dafür jedes Mal mit seinem nicht exportierbaren Schlüssel aus der Anmeldung unterschreiben. Ein gestohlenes Token allein nützt einem Angreifer deshalb nichts. Eine Sitzung darf offline höchstens `offlineSessionMaxAgeSeconds` nach ihrer Anmeldung weiterlaufen (Standard 12 h).
- **Offline-Anmeldung (optional).** Ist `offlineLogin` eingeschaltet, können sich Benutzer anmelden, die sich **schon einmal online an genau diesem Kunden-Server angemeldet haben**. Das Passwort wird gegen den lokalen Speicher geprüft. Er ist mit argon2id gehasht, mit AES-256-GCM verschlüsselt und an diesen Server gebunden. Neue Benutzer können sich offline nicht anmelden.
- **Ohne gültige Lizenz-Lease geht nichts.** Der Kunden-Server holt im Online-Betrieb regelmäßig eine vom Lizenzserver signierte Lease. Sie ist nur für eine Kulanzzeit gültig (Standard 72 h, pro Lizenz einstellbar). Ist sie abgelaufen, schlagen Offline-Tokens und Offline-Anmeldungen mit `503 license_unavailable` fehl. Die Sitzung bleibt erhalten, aber Anfragen scheitern, bis der Lizenzserver wieder erreichbar ist.
- **Journal.** Offline-Anmeldungen, Verdrängungen und Abmeldungen werden mitgeschrieben.

Ist der Lizenzserver wieder erreichbar:

1. Der Kunden-Server lädt das Journal hoch. Der Lizenzserver wendet „letzte Anmeldung gewinnt“ an und kann den Kunden-Server anweisen, Offline-Sitzungen zu beenden.
2. Fortgesetzte Sitzungen kehren zum zentralen Refresh zurück, ohne dass der Benutzer etwas merkt.
3. Sitzungen aus einer Offline-Anmeldung haben kein zentrales Refresh-Token. Sie bekommen nach `reauthGraceSeconds` (Standard 10 min) `reauthRequired`, und der Benutzer meldet sich einmal neu an.

## Installation

### Voraussetzungen

| Komponente | Voraussetzung |
| --- | --- |
| Lizenzserver | Node.js 22.5 oder neuer, MariaDB 11.4+, MySQL 8.4+, PostgreSQL 15+ (mit `npm install pg`) oder SQLite (nur eine Instanz), optional Redis |
| Kunden-Server | Node.js 22.5 oder neuer (nutzt das eingebaute `node:sqlite`), Redis bei mehreren Instanzen |
| Client | aktueller Browser oder Node.js 22.5 oder neuer, keine Abhängigkeiten |

Alle öffentlichen Adressen müssen **https** verwenden. `http://` ist nur für `*.localhost` mit `allowInsecureLocalhost` erlaubt, also für die Entwicklung.

### Paketquelle einrichten

Die Pakete liegen öffentlich auf [npmjs.com](https://www.npmjs.com/) unter dem Scope `@stvischer`. Ein Token oder eine `.npmrc` ist nicht nötig. Versionen mit Zusatz wie `0.1.0-alpha.2` sind Vorabversionen unter dem dist-tag `alpha`. `@alpha` installiert immer die neueste davon.

Wer früher GitHub Packages genutzt hat, entfernt die Zeile `@stvischer:registry=https://npm.pkg.github.com` aus seiner `.npmrc`.

Jede Seite installiert nur ihr Paket:

```sh
npm install @stvischer/license-server@alpha   # zentraler Server
npm install @stvischer/auth-server@alpha      # jeder Kunden-Server
npm install @stvischer/auth-client@alpha      # Frontend des Kunden
```

### Lizenzserver einrichten

1. **Datenbank anlegen.** Eine leere Datenbank und ein Benutzer mit vollen Rechten darauf. MariaDB, MySQL und PostgreSQL gehen gleichermaßen. SQLite reicht für eine einzelne Instanz (`DATABASE_URL=sqlite:/var/lib/license-server/license.db`). Die URL-Formen und Grenzen stehen im [README des Lizenzservers](packages/license-server/README.md#datenbanken).
2. **Umgebung setzen.**

   ```sh
   export DATABASE_URL=mariadb://license:<passwort>@db:3306/license
   export ISSUER=https://license.example.com          # öffentliche Adresse, https
   export KEYS_DIR=/var/lib/license-server/keys       # Signaturschlüssel, wird beim ersten Start angelegt
   export METRICS_TOKEN=$(openssl rand -hex 32)       # optional, schaltet /metrics ein
   export REDIS_URL=redis://redis:6379/0              # optional
   ```

   `KEYS_DIR` enthält den privaten Signaturschlüssel. Das Verzeichnis gehört auf ein gesichertes, persistentes Volume und muss ins Backup.

3. **Kunden anlegen.** Kunden, Lizenzen, OAuth-Clients und Accounts kommen aus einer Seed-Datei. `${VAR}` wird aus der Umgebung ersetzt, damit keine Geheimnisse in der Datei stehen:

   ```json
   {
     "customers": [
       {
         "id": "customer-a",
         "name": "Kunde A",
         "license": { "status": "active", "expiresAt": null, "maxSessions": 1, "leaseGracePeriodSeconds": 259200 },
         "client": {
           "clientId": "customer-a",
           "clientSecret": "${CUSTOMER_A_SECRET}",
           "audience": "https://app.kunde-a.example",
           "backchannelLogoutUri": "https://app.kunde-a.example/auth/backchannel-logout",
           "offlineLogin": true
         },
         "accounts": [{ "email": "alice@kunde-a.example", "password": "${ALICE_INITIAL_PASSWORD}", "name": "Alice" }]
       }
     ]
   }
   ```

   - `clientSecret`: ein langer Zufallswert, z. B. `openssl rand -hex 32`. Der Lizenzserver speichert nur seinen SHA-256-Hash. Der Klartext existiert danach nur in der Seed-Umgebung und auf dem Kunden-Server.
   - `audience`: die öffentliche Adresse des Kunden-Servers.
   - `backchannelLogoutUri`: `https://<Kunden-Server>/auth/backchannel-logout`.
   - `leaseGracePeriodSeconds`: wie lange der Kunden-Server ohne Lizenzserver arbeiten darf.

4. **Starten.**

   ```sh
   license-server seed customers.json --if-empty   # nur beim ersten Mal
   license-server start                            # wendet Migrationen selbst an
   ```

   Alternativ startet `SEED_FILE=customers.json license-server start` und spielt die Datei ein, wenn die Datenbank leer ist. Accounts, die schon existieren, überspringt das Seeding. Was die CLI verwaltet (Status, Ablaufdatum und Kulanzzeit der Lizenz, Offline-Login-Schalter), setzt die Seed-Datei nur beim Anlegen eines Kunden. Ein erneutes Einspielen ändert es nicht mehr.

   Im eigenen Code geht es auch ohne CLI:

   ```js
   import { createLicenseServer } from '@stvischer/license-server';

   const server = await createLicenseServer({ issuer, databaseUrl, keysDir, onAlert: (a) => pager.send(a) });
   await server.listen(3000);
   // beim Herunterfahren: await server.close()
   ```

5. **Reverse-Proxy.** Der Lizenzserver gehört hinter einen TLS-terminierenden Proxy. Nach außen erreichbar sein müssen nur die Endpunkte für die Kunden-Server: Discovery (`/.well-known/openid-configuration`), `/jwks`, `/token`, `/token/revocation`, `/sync/*` und `/session/logout`. `/healthz` und `/metrics` gehören ins interne Netz.
6. **Mehrere Instanzen** des Lizenzservers teilen sich eine Datenbank (nicht SQLite) und ein `KEYS_DIR`, etwa auf einem gemeinsamen Volume. Redis ist dafür nicht nötig. Siehe [Mehrere Instanzen](packages/license-server/README.md#mehrere-instanzen) im README des Lizenzservers.

### Kunden-Server einbinden

1. **UUID erzeugen** (`uuidgen`). Sie kommt als `SERVER_ID` in die `.env` des Servers, zusammen mit Client-ID, Client-Secret, Issuer-Adresse und, wenn der Offline-Login eingeschaltet ist, einem `OFFLINE_STORE_KEY` (mindestens 32 Zufallsbytes, z. B. `openssl rand -hex 32`, nicht im `stateDir` ablegen).
2. **Paket einbinden** (Beispiel mit reinem `node:http`, ein Framework ist nicht nötig):

   ```js
   import http from 'node:http';
   import { createAuthServer } from '@stvischer/auth-server';

   const auth = await createAuthServer({
     serverId: process.env.SERVER_ID,
     issuer: 'https://license.example.com',
     audience: 'https://app.kunde-a.example',
     clientId: 'customer-a',
     clientSecret: process.env.CLIENT_SECRET,
     stateDir: '/var/lib/kunde-a/auth',           // Schlüssel, Lease, Zustand, Passwortspeicher
     offlineLogin: true,
     offlineStoreKey: process.env.OFFLINE_STORE_KEY,
     trustedProxies: ['10.0.0.0/8'],              // Adressen des eigenen Reverse-Proxys
   });

   const server = http.createServer(async (req, res) => {
     if (await auth.handle(req, res)) return;      // alle /auth/*-Endpunkte
     if (req.url.startsWith('/api/')) {
       const result = await auth.verifyRequest(req);
       if (!result.ok) {
         res.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
         return res.end(JSON.stringify(result.body)); // 401 invalid_token oder session_revoked
       }
       // result.claims enthält sub, sid, customer_id, license_id, …
     }
     // … eigene Routen
   });
   auth.attach(server, { path: '/auth/events' }); // WebSocket für Sitzungsereignisse
   server.listen(8080);
   process.on('SIGTERM', async () => {
     await auth.close();
     server.close();
   });
   ```

3. **`trustedProxies` setzen**, wenn der Server hinter einem Reverse-Proxy läuft. Nur von diesen Adressen wird `X-Forwarded-For` geglaubt. Fehlt die Option, teilen sich alle Benutzer das IP-Rate-Limit des Proxys, und das Paket schreibt einmal eine Warnung ins Log.
4. **Erster Start online.** Beim ersten Aufruf registriert der Lizenzserver die UUID und meldet den Alarm `new_server_uuid`. Das ist erwartet. Danach `GET /auth/status` prüfen: `lease.valid` muss `true` sein, bevor man sich auf den Offline-Betrieb verlässt.
5. **Mehrere Instanzen** eines Kunden-Servers brauchen dieselbe `SERVER_ID`, dieselben Client-Zugangsdaten, denselben Inhalt von `stateDir` und eine gemeinsame Redis (`redisUrl`). Redis trägt Sperrliste, Autorisierungscodes und die Verteilung der WebSocket-Nachrichten.

Ein vollständiges Beispiel ist der Kunden-Server der Sandbox in [`sandbox/customer-server/`](sandbox/customer-server/): `app.mjs` für das Routing, `server.mjs` für Start und Stopp, `config.mjs` für die Umsetzung von Umgebungsvariablen in Optionen.

### Client einbinden

```js
import { createAuthClient } from '@stvischer/auth-client';

const client = createAuthClient({
  serverUrl: 'https://app.kunde-a.example',               // der Kunden-Server
  clientId: 'customer-a',
  redirectUri: 'https://app.kunde-a.example/callback',    // Standard im Browser: `${location.origin}/`
});
```

## Benutzung

### In der Anwendung

```js
// Auf der Rücksprungseite (oder bei jedem Laden der Seite):
if (client.isRedirectCallback()) {
  await client.handleRedirectCallback(); // prüft state und tauscht den Code
  history.replaceState(null, '', '/');
}
await client.ready; // stellt eine laufende Sitzung wieder her (anderer Tab oder gespeichertes Refresh-Token)

if (!client.isAuthenticated) await client.login(); // leitet zum Anmeldeformular

const res = await client.fetch('/api/orders'); // hängt Authorization: Bearer … an
await client.logout();                          // meldet in allen Tabs ab
```

- `client.fetch()` löst relative Adressen gegen `serverUrl` auf und verweigert fremde Origins, damit das Token den Kunden-Server nie verlässt.
- Es erneuert ein fast abgelaufenes Token vor dem Senden. Bei `401 invalid_token` erneuert es einmal und wiederholt die Anfrage einmal.
- Der Request-Body muss sich deshalb erneut senden lassen (String, `FormData`, `Blob`, …).

### Auf Ereignisse reagieren

Jede Art, wie eine Sitzung enden kann, kommt als Ereignis an. Ereignisse werden erst ausgelöst, wenn der Zustand des Clients schon aktualisiert ist: In einem `forcedLogout`-Listener ist `client.isAuthenticated` bereits `false`.

| Ereignis | Wann |
| --- | --- |
| `authenticated` | Anmeldung fertig, oder Sitzung wiederhergestellt bzw. aus einem anderen Tab übernommen |
| `tokenRefreshed` | Access-Token erneuert (zentral oder offline) |
| `forcedLogout` | Der Server hat die Sitzung beendet. `reason`: `superseded` (anderswo angemeldet), `license_invalid` (Lizenz ungültig), `revoked` (z. B. Account gesperrt, Refresh-Token wiederverwendet) |
| `loggedOut` | `logout()` wurde aufgerufen, in diesem oder einem anderen Tab |
| `modeChanged` | Der Kunden-Server ist in den Offline-Modus gewechselt oder zurück (`mode`: `online`/`offline`) |
| `reauthRequired` | Eine Offline-Sitzung muss sich neu anmelden |
| `connection` | Zustand des WebSockets (nur im Leader-Tab) |
| `error` | Fehler, die zu keiner einzelnen Anfrage gehören, z. B. `MultiTabUnsupported` |

Typische Reaktionen in der Oberfläche:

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

client.events.on('modeChanged', ({ mode }) => {
  banner.hidden = mode === 'online';
  banner.textContent = 'Eingeschränkter Betrieb: Der zentrale Anmeldedienst ist nicht erreichbar. Sie bleiben angemeldet.';
});
```

### In Node

In Node gibt es keine Browser-Weiterleitung. Stattdessen bekommt der Client eine Funktion `authorize(url)`, die das Anmeldeformular ausfüllt und die Rücksprung-Adresse zurückgibt. `login()` erledigt dann den ganzen Ablauf. Der Speicher liegt in Node standardmäßig im Arbeitsspeicher; mit `storage` übersteht die Sitzung einen Neustart.

### Lizenzserver verwalten

```text
license-server account add <email> --customer <id> --password <pw> [--name <name>]
license-server account password <email> --password <pw>
license-server account disable|enable <email>         # disable beendet die Sitzungen des Accounts
license-server server list [--customer <id>]          # UUIDs der Kunden-Server, erster/letzter Kontakt
license-server server block|unblock <uuid>            # gesperrte Server bekommen 403 server_blocked
license-server license show|suspend|resume <kunde>    # suspend beendet alle Sitzungen (license_invalid)
license-server license grace <kunde> <dauer>          # Kulanzzeit der Lease, z. B. 72h
license-server license expire <kunde> <ISO-Datum|now|never>
license-server customer offline-login <kunde> on|off
license-server keys rotate                            # neuer Signaturschlüssel, danach neu starten
```

Nach `keys rotate` bleibt der alte Schlüssel für `keyRotationOverlapSeconds` (Standard 24 h) in der JWKS. So bleiben bereits ausgestellte Tokens gültig.

## Offline-Betrieb konfigurieren

| Einstellung | Wo | Wirkung |
| --- | --- | --- |
| `offlineLogin` | Seed des Kunden und Option von `auth-server` | Erlaubt Anmeldungen während eines Ausfalls für Benutzer, die der Server kennt. Speichert dafür verschlüsselte Passwort-Prüfwerte auf dem Kunden-Server |
| `leaseGracePeriodSeconds` | Lizenz (`license grace`) | Wie lange ein Kunden-Server ohne Lizenzserver arbeiten darf (Standard 72 h) |
| `offlineSessionMaxAgeSeconds` | `auth-server` | Wie lange nach der Anmeldung eine Sitzung offline weiterlaufen darf (Standard 12 h) |
| `offlineTokenTtlSeconds` | `auth-server` | Lebensdauer der Offline-Tokens; bei jeder Erneuerung werden Sperrliste und Lease geprüft (Standard 15 min) |
| `reauthGraceSeconds` | `auth-server` | Wie lange Sitzungen aus einer Offline-Anmeldung nach der Wiederherstellung weiterlaufen (Standard 10 min) |
| `healthCheck.*` | `auth-server` | Wie schnell der Modus wechselt (Standard: 3 fehlgeschlagene Prüfungen im Abstand von 15 s) |

Abwägungen:

- **Passwort-Prüfwerte auf dem Kunden-Server.** Sie sind mit argon2id gehasht, mit AES-GCM verschlüsselt und an den Server gebunden. Wer aber den Kunden-Server samt `offlineStoreKey` vollständig übernimmt, kann sie offline durchprobieren. `offlineLogin` deshalb nur einschalten, wo Anmeldungen während eines Ausfalls wirklich gebraucht werden. Beim Ausschalten werden die gespeicherten Einträge beim nächsten Start gelöscht.
- **Die Einzelsitzung gilt während eines Ausfalls nur pro Kunden-Server.** Erst wenn das Journal hochgeladen ist, gewinnt die neueste Anmeldung. Ein Benutzer könnte kurzzeitig auf jedem ausgefallenen Server eine Sitzung haben.
- **Sperrungen beim Lizenzserver** (Lizenz gesperrt, Account deaktiviert, Passwort geändert) erreichen einen Offline-Server erst nach der Wiederherstellung. Kulanzzeit der Lease, maximales Sitzungsalter und Lebensdauer der Offline-Tokens begrenzen dieses Zeitfenster. Die Kulanzzeit sollte so kurz sein, wie der Betrieb es erlaubt.

## Betrieb und Überwachung

- **Zustand:** `GET /healthz` am Lizenzserver prüft die Datenbankverbindung. `GET /auth/status` am Kunden-Server zeigt Modus, Lease, letzte Synchronisation und Gesundheitsprüfung.
- **Metriken:** `GET /metrics` am Lizenzserver liefert Prometheus-Metriken, aber nur mit gesetztem `METRICS_TOKEN` und dem Header `Authorization: Bearer <token>`. Ohne Token antwortet der Endpunkt mit 404. Die Zähler enthalten Kunden- und Server-Kennungen, das Token gehört daher nicht in öffentliche Konfiguration.
- **Alarme:** Der Lizenzserver meldet unter anderem neue Server-UUIDs, Uhrzeitabweichungen eines Kunden-Servers, wiederholt fehlgeschlagene Back-Channel-Logouts sowie lange oder häufige Offline-Phasen. Ohne `onAlert` landen sie als `ALERT {…}` im Log.
- **Rate-Limits:** Anmeldungen sind pro Account (10/min), pro IP-Adresse des Benutzers (30/min) und pro Kunden-Server (600/min) begrenzt.
- **Backups:** Datenbank (bzw. SQLite-Datei) und `KEYS_DIR` des Lizenzservers; `stateDir` jedes Kunden-Servers. Den `offlineStoreKey` getrennt davon aufbewahren.
- **Vor der Inbetriebnahme:** die [Checkliste](docs/configuration.md#9-checkliste-vor-der-inbetriebnahme) im Konfigurationshandbuch durchgehen.

## Bekannte Einschränkungen

Diese Punkte sind für das Alpha bekannt und in den CHANGELOGs der Pakete beschrieben:

- **Nur ein Standort pro Kunde.** Mehrere Kunden-Server desselben Kunden teilen sich eine Back-Channel-Adresse, und Tokens sind nicht an einen Standort gebunden. Mehrere Standorte sind geplant ([`multi-site-customers`](openspec/changes/multi-site-customers)).
- **Das Login-Limit pro Account zählt nach E-Mail-Adresse über alle Kunden.** Viele falsche Passwörter über den Server eines Kunden können einen Account eines anderen Kunden für die Dauer des Zeitfensters blockieren.
- **Die Offline-Anmeldung verrät, ob sich jemand schon einmal an diesem Server angemeldet hat**, weil unbekannte und bekannte Benutzer unterschiedliche Antworten bekommen.
- **`offlineStoreKey` wird nicht gestreckt** (nur HKDF). Er muss deshalb lang und zufällig sein.
- **`/healthz` gibt die Fehlermeldung der Datenbank zurück.** Nicht öffentlich erreichbar machen.
- **Uhrzeit-Alarme beruhen auf der Zeitangabe des Kunden-Servers** (`X-Server-Time`). Ein kompromittierter Kunden-Server kann sie fälschen. Auf die Tokenprüfung hat das keinen Einfluss.
- **Getestet nur unter Linux**, der Client nur in Chromium und Node. macOS, Windows/WSL2, Firefox und Safari sind ungetestet.

## Ausprobieren in der Sandbox

Die [Sandbox](sandbox/README.md) startet das ganze System lokal mit Docker:

- den Lizenzserver mit MariaDB und Redis,
- zwei Kunden-Server mit einer Demo-Anwendung (Kunde A mit, Kunde B ohne Offline-Login),
- Störungen auf Knopfdruck: Netzwerk trennen, Lizenzserver abschalten, Uhrzeit verstellen, Lizenz sperren.

```sh
npm install
npm run sandbox -- up              # Port 80 belegt? npm run sandbox -- up --port 8080
```

Danach <http://customer-a.localhost> im Browser öffnen und den Abläufen in der Sandbox-README folgen. Die Sandbox ist nur über `127.0.0.1` erreichbar, weil alle Passwörter darin öffentliche Testwerte sind. Sie ist auch der schnellste Weg, eine Kunden-Server-Integration einmal komplett zu sehen, bevor ein echter Kunde angebunden wird.

`npm run sandbox:walkthrough` spielt die Abläufe automatisch mit Playwright durch.

## Entwicklung

### Aufbau des Repositorys

```text
packages/   die drei npm-Pakete (jedes steht für sich, keine Importe untereinander)
docs/       protocol.md (Protokoll), configuration.md (Konfigurationshandbuch)
test/       paketübergreifende Tests: Contract, Browser (Playwright), E2E, Installation
sandbox/    Docker-Umgebung für manuelle und automatische Tests, siehe sandbox/README.md
openspec/   Design, Spezifikationen und Aufgabenlisten
```

### Tests

```sh
npm install
npx playwright install chromium-headless-shell       # einmalig, für die Browser-Tests
docker run -d --name auth-test-mariadb -e MARIADB_ROOT_PASSWORD=test -p 127.0.0.1:33306:3306 mariadb:11.4
export TEST_DATABASE_URL=mariadb://root:test@127.0.0.1:33306/license_test
export TEST_REDIS_URL=redis://127.0.0.1:36379/0      # optional
npm test                 # Tests jedes Pakets
npm run test:contract    # die Pakete stimmen mit docs/protocol.md überein
npm run test:browser     # Verhalten mehrerer Tabs in Chromium
npm run test:e2e         # echter Lizenzserver mit MariaDB, Kunden-Server, Clients in Node und Chromium
npm run test:install     # npm pack → Installation in ein leeres Projekt → Import
npm run lint && npm run format:check && npm run typecheck
```

Ohne `TEST_DATABASE_URL` laufen die Tests des Lizenzservers auf SQLite. Die Contract- und E2E-Tests, die eine MariaDB brauchen, werden dann übersprungen, ebenso die Redis-Tests ohne `TEST_REDIS_URL`. `TEST_DATABASE_URL` darf für die Tests des Lizenzservers auch auf MySQL oder PostgreSQL zeigen (siehe [README des Lizenzservers](packages/license-server/README.md#entwicklung)). Die E2E-Tests laufen nur gegen MariaDB.

### Releases

Jedes Paket wird einzeln über ein Tag veröffentlicht: `license-server@x.y.z`, `auth-server@x.y.z` oder `auth-client@x.y.z`. Der Workflow [`release.yml`](.github/workflows/release.yml) testet das Paket und packt es. Dann legt er ein GitHub-Release mit dem CHANGELOG als Text an und veröffentlicht das Paket auf npmjs.com. Dafür braucht das Repository das Secret `NPM_TOKEN`, einen npm-Token mit Schreibrecht für `@stvischer`. Fehlt es, bricht der Workflow gleich am Anfang ab. Versionen mit Zusatz (`-alpha.1`) werden als Pre-release und unter dem passenden dist-tag veröffentlicht.
