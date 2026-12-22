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
- Der Kern arbeitet mit reinem Node-`http` und hängt von keinem Framework ab. Für Express, Fastify, Koa und Fetch-API-Frameworks wie Hono gibt es Treiber (siehe [Frameworks](#frameworks)).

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

### Gegenstück beim Lizenzserver

Mehrere Optionen müssen zu dem passen, was für diesen Kunden beim Lizenzserver eingerichtet ist. Dort kommen sie aus der Seed-Datei, siehe [Lizenzserver einrichten](../../README.md#lizenzserver-einrichten) und [Kunden-Server einbinden](../../README.md#kunden-server-einbinden) im Haupt-README.

| Option hier | Beim Lizenzserver |
| --- | --- |
| `issuer` | `ISSUER` des Lizenzservers, genau so geschrieben. Ein abschließender `/` wird hier entfernt |
| `clientId`, `clientSecret` | `client.clientId` und `client.clientSecret` des Kunden. Der Lizenzserver speichert nur den Hash des Secrets |
| `audience` | `client.audience` des Kunden |
| `publicUrl` (Standard: `audience`) | `client.backchannelLogoutUri` muss `<publicUrl>/auth/backchannel-logout` lauten |
| `serverId` | Muss nicht eingetragen werden. Der Lizenzserver registriert die UUID beim ersten Aufruf und meldet dabei den erwarteten Alarm `new_server_uuid` |
| `offlineLogin` | `client.offlineLogin` muss dort ebenfalls eingeschaltet sein. Offline-Anmeldungen gelten nur, wenn beide Schalter an sind. Ist der zentrale Schalter aus, speichert der Kunden-Server keine Prüfwerte, löscht die vorhandenen und lehnt Offline-Anmeldungen mit `central_login_unavailable` ab. Den zentralen Schalter erfährt er aus der Lease, aus jeder Online-Anmeldung und aus dem Account-Sync (siehe [Offline-Betrieb](#offline-betrieb)) |

Ob alles passt, zeigt nach dem ersten Start `GET /auth/status`. `issuer` muss dort gesetzt sein, und `lease.valid` muss `true` sein, bevor man sich auf den Offline-Betrieb verlässt. Mit `offlineLogin: true` muss außerdem `offlineLogin` in der Antwort `true` sein. Steht es auf `false`, zeigt `centralOfflineLogin`, dass der zentrale Schalter aus ist.

### API

`createAuthServer(options)` liefert ein Objekt mit diesen Funktionen:

| Funktion | Bedeutung |
| --- | --- |
| `handle(req, res)` | Liefert `true` für die Routen, die das Paket selbst bedient |
| `verifyRequest(req)` | Prüft das Access-Token einer API-Anfrage. Ergebnis: `{ ok: true, claims }` oder `{ ok: false, status, headers, body }` |
| `verifyAuthorization(header)` | Wie `verifyRequest`, aber mit dem Wert des `Authorization`-Headers statt eines Requests, etwa `verifyAuthorization('Bearer eyJ…')` |
| `attach(server, { path })` | Hängt den WebSocket für Sitzungsereignisse an einen Node-`http.Server`. `path` ist `/auth/events` und sollte so bleiben, weil `@stvischer/auth-client` genau diesen Pfad verwendet |
| `status()` | Der Inhalt von `/auth/status` |
| `mode` | `online` oder `offline` |
| `close()` | Herunterfahren: Timer, WebSockets, Redis und Passwortspeicher. Vor `server.close()` aufrufen |

Das Paket exportiert außerdem:

| Export | Bedeutung |
| --- | --- |
| `resolveOptions(options)` | Prüft Optionen und füllt Standardwerte ein, ohne etwas zu starten. Eignet sich, um eine Konfiguration vorab zu prüfen |
| `DEFAULTS` | Die Standardwerte (eingefroren) |
| `ConfigurationError` | Fehler bei ungültigen Optionen, siehe [Prüfungen beim Start](#prüfungen-beim-start) |
| `createSqliteAdapter(file)` | Der mitgelieferte SQLite-Adapter für den Passwortspeicher. Asynchron, liefert den Adapter als Promise |
| `protocol` | Pfade, Fehlercodes und Nachrichtentypen des Protokolls als Konstanten |

### Endpunkte

| Route | Zweck |
| --- | --- |
| `GET/POST /auth/authorize` | Anmeldeformular (PKCE S256, `state`, `ofk`). Online wird an den Lizenzserver weitergeleitet, offline gegen den lokalen Passwortspeicher geprüft |
| `POST /auth/token` | Code-Austausch, und Refresh mit Weiterleitung an den Lizenzserver. Offline lautet die Antwort `503 central_unavailable` |
| `POST /auth/offline/token` | Offline-Fortsetzung mit einem Nachweis über den Offline-Schlüssel des Clients |
| `POST /auth/logout` | Abmeldung. Online wird sie an den Lizenzserver weitergeleitet, offline ins Journal geschrieben |
| `GET /auth/status` | Modus, Lease, letzte Synchronisation und Zustand. `offlineLogin` ist der wirksame Zustand, `centralOfflineLogin` (`value`, `source`, `at`) der zentrale Schalter |
| `POST /auth/backchannel-logout` | Logout-Tokens vom Lizenzserver |
| `GET /auth/events` | WebSocket für Sitzungsereignisse: `auth`, `subscribed`, `session.revoked` (Close-Code 4001), `mode`, `reauth_required` |

### Client-IP hinter einem Reverse-Proxy

Das Rate-Limit pro IP-Adresse und die an den Lizenzserver gemeldete Benutzer-IP beruhen auf der Adresse des Benutzers.

- **Mit `trustedProxies`:** `X-Forwarded-For` wird nur gelesen, wenn die Verbindung von einem der aufgeführten Proxys kommt. Erlaubt sind IP-Adressen, CIDR-Bereiche und `loopback`. Die Kette wird dann von rechts gelesen, und der erste nicht vertrauenswürdige Eintrag gilt als Benutzeradresse.
- **Ohne `trustedProxies`:** Es zählt die Adresse der Verbindung. Ein Benutzer kann sich also keine eigene Adresse ausdenken, um dem Rate-Limit zu entgehen.
- Läuft der Server hinter einem Reverse-Proxy, **muss** `trustedProxies` gesetzt werden. Sonst teilen sich alle Benutzer das Rate-Limit des Proxys. Ein ignorierter Header wird einmal im Log gemeldet.

## Frameworks

Für Express, Fastify, Koa und Fetch-API-Frameworks (Hono, Next.js Route Handler) gibt es Treiber als eigene Einstiegspunkte des Pakets:

| Import | Framework | Claims im Handler |
| --- | --- | --- |
| `@stvischer/auth-server/express` | Express 5 | `req.auth` |
| `@stvischer/auth-server/fastify` | Fastify 5 | `request.auth` |
| `@stvischer/auth-server/koa` | Koa 2 und 3 | `ctx.state.auth` |
| `@stvischer/auth-server/fetch` | Fetch-API unter Node, Hono 4 und 5 | Rückgabe von `requireAuth`, bei Hono `c.get('auth')` |

Für alle Treiber gilt:

- **Gleiches Verhalten.** Ein Treiber enthält keine eigene Auth-Logik. Statuscodes, Header und Bodys kommen aus dem Kern und sind dieselben wie mit reinem `http`. Eine Konformitäts-Testsuite prüft das für jeden Treiber.
- **Keine Framework-Abhängigkeit.** Die Frameworks sind optionale Peer-Dependencies. Ein Treiber lädt sein Framework nicht selbst, der Import gelingt also auch ohne installiertes Framework.
- **An der Wurzel einhängen.** Die Pfade `/auth/*` sind durch das Protokoll festgelegt. Ein Treiber unter einem Präfix (`app.use('/x', …)`) findet keine Route.
- **Vor den Body-Parsern einhängen.** Dann liest der Kern den Body selbst, mit seinem Limit von 64 KiB und seinen Content-Type-Regeln. Ein Body, den ein Parser schon gelesen hat, wird trotzdem angenommen. Kaputtes JSON oder einen zu großen Body beantwortet dann aber der Parser, nicht der Kern. Hat eine Middleware den Body gelesen, ohne ein Objekt zu hinterlassen, antwortet der Treiber `400 invalid_request` und meldet das einmal im Log.
- **Client-IP nur über `trustedProxies`.** Treiber lesen die Adresse der Verbindung und werten `X-Forwarded-For` nach `trustedProxies` aus (siehe [Client-IP](#client-ip-hinter-einem-reverse-proxy)). Proxy-Einstellungen des Frameworks wie `trust proxy` (Express) oder `trustProxy` (Fastify) haben keinen Einfluss.
- **Abgelehnte Tokens.** `requireAuth` beendet die Anfrage mit der Antwort des Kerns, also `401` mit `WWW-Authenticate` und dem JSON-Body (`invalid_token` oder `session_revoked`). Der Handler der Route läuft dann nicht.

Die Treiber im Überblick. Jede Factory nimmt die Instanz aus `createAuthServer()` und wirft einen `TypeError`, wenn sie etwas anderes bekommt.

| Aufruf | Optionen | Liefert |
| --- | --- | --- |
| `expressAuth(auth)` | keine | `routes` (Middleware), `requireAuth()` (Middleware-Factory), `attach(server, { path })` |
| `koaAuth(auth)` | keine | `routes` (Middleware), `requireAuth()` (Middleware-Factory), `attach(server, { path })` |
| `app.register(fastifyAuth, { auth, webSocket })` | `webSocket`: Standard `true`. `false` hängt keinen WebSocket an | Decorators `app.requireAuth` (preHandler) und `request.auth` |
| `honoAuth(auth, { remoteAddress })` | `remoteAddress(request, c)`: optional, Standard ist die Socket-Adresse von `@hono/node-server` | `routes` (Middleware), `requireAuth()` (Middleware-Factory), `attach(server, { path })` |
| `fetchAuth(auth, { remoteAddress })` | `remoteAddress(request, ...args)`: Pflicht. Zusätzliche Argumente von `handle` werden durchgereicht | `handle(request, ...args)` → `Response` oder `null`, `requireAuth(request)` → `{ ok: true, claims }` oder `{ ok: false, response }`, `attach(server, { path })` |

`attach` funktioniert wie beim Kern. `path` bleibt beim Standard `/auth/events`.

### Express

```js
import express from 'express';
import { createAuthServer } from '@stvischer/auth-server';
import { expressAuth } from '@stvischer/auth-server/express';

const auth = await createAuthServer({ /* Optionen wie oben */ });
const a = expressAuth(auth);

const app = express();
app.use(a.routes); // /auth/*-Endpunkte, an der Wurzel und vor express.json()
app.use(express.json());
app.get('/api/whoami', a.requireAuth(), (req, res) => res.json(req.auth));

const server = app.listen(8080);
a.attach(server); // WebSocket für Sitzungsereignisse unter /auth/events
process.on('SIGTERM', async () => {
  await auth.close();
  server.close();
});
```

Der Treiber schreibt seine Antworten direkt über `res.writeHead`/`res.end`. Express fügt deshalb kein `ETag` hinzu und beantwortet `/auth/status` nie mit `304`.

### Koa

```js
import Koa from 'koa';
import { bodyParser } from '@koa/bodyparser';
import { createAuthServer } from '@stvischer/auth-server';
import { koaAuth } from '@stvischer/auth-server/koa';

const auth = await createAuthServer({ /* Optionen wie oben */ });
const a = koaAuth(auth);

const app = new Koa();
app.use(a.routes); // /auth/*-Endpunkte, vor dem Body-Parser
app.use(bodyParser());
const guard = a.requireAuth();
app.use(async (ctx, next) => {
  if (ctx.path !== '/api/whoami') return next();
  await guard(ctx, async () => {
    ctx.body = ctx.state.auth;
  });
});

const server = app.listen(8080);
a.attach(server); // WebSocket für Sitzungsereignisse unter /auth/events
process.on('SIGTERM', async () => {
  await auth.close();
  server.close();
});
```

Mit `@koa/router` wird der Schutz wie jede andere Middleware vor den Handler gesetzt: `router.get('/api/whoami', a.requireAuth(), handler)`. Der Treiber schreibt über `ctx.status`, `ctx.set` und `ctx.body`, sodass Koa-Middleware wie Logger die Antworten sieht.

### Fastify

```js
import Fastify from 'fastify';
import { createAuthServer } from '@stvischer/auth-server';
import { fastifyAuth } from '@stvischer/auth-server/fastify';

const auth = await createAuthServer({ /* Optionen wie oben */ });

const app = Fastify();
await app.register(fastifyAuth, { auth }); // /auth/*-Endpunkte und WebSocket für Sitzungsereignisse
app.get('/api/whoami', { preHandler: app.requireAuth }, async (request) => request.auth);

await app.listen({ port: 8080 });
const server = app.server;
process.on('SIGTERM', async () => {
  await auth.close();
  await app.close();
});
```

So arbeitet das Plugin mit Fastify zusammen:

- **Decorators.** `request.auth` und `app.requireAuth` gelten für die Instanz, auf der das Plugin registriert ist, wie bei `fastify-plugin`.
- **Bodys.** Die Auth-Routen liegen in einem eigenen gekapselten Kontext. Dort ersetzt das Plugin die Body-Parser von Fastify durch einen, der die rohen Bytes an den Kern gibt. Die Parser der übrigen Routen bleiben unberührt.
- **WebSocket.** Ohne `@fastify/websocket` hängt sich das Plugin an `app.server`. Mit `@fastify/websocket` wird `/auth/events` zu einer WebSocket-Route von Fastify. Dafür muss `@fastify/websocket` **vor** `fastifyAuth` registriert werden. Mit `{ auth, webSocket: false }` hängt das Plugin keinen WebSocket an.

### Hono

```js
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createAuthServer } from '@stvischer/auth-server';
import { honoAuth } from '@stvischer/auth-server/fetch';

const auth = await createAuthServer({ /* Optionen wie oben */ });
const h = honoAuth(auth);

const app = new Hono();
app.use(h.routes); // /auth/*-Endpunkte
app.get('/api/whoami', h.requireAuth(), (c) => c.json(c.get('auth')));

const server = serve({ fetch: app.fetch, port: 8080 });
h.attach(server); // WebSocket für Sitzungsereignisse unter /auth/events
process.on('SIGTERM', async () => {
  await auth.close();
  server.close();
});
```

`honoAuth` liest die Adresse der Verbindung so wie `getConnInfo()` von `@hono/node-server`. Für einen anderen Node-Adapter wird sie als `honoAuth(auth, { remoteAddress: (request, c) => … })` übergeben.

### Fetch-API (Next.js und andere)

`fetchAuth` arbeitet mit `Request` und `Response`:

```js
import { fetchAuth } from '@stvischer/auth-server/fetch';

const a = fetchAuth(auth, { remoteAddress: (request) => clientAddressOf(request) });

const response = (await a.handle(request)) ?? (await appHandler(request)); // null: kein Auth-Pfad, Body ungelesen
const result = await a.requireAuth(request); // { ok: true, claims } oder { ok: false, response }
if (!result.ok) return result.response;
```

Für die Fetch-API gilt zusätzlich:

- **`remoteAddress` ist Pflicht.** Die Fetch-API kennt keinen Socket. Ohne die Option bricht `fetchAuth` mit einem `ConfigurationError` ab, statt alle Benutzer unter einer Adresse zu drosseln.
- **IP auf Plattformen ohne Socket.** Bei Next.js Route Handlern gibt `remoteAddress` die Adresse zurück, die die Plattform ermittelt, etwa einen Header, den ihr Proxy **immer überschreibt**. Ein Header, den der Benutzer selbst setzen kann, hebelt das Rate-Limit aus. `X-Forwarded-For` wird danach wie überall nur nach `trustedProxies` ausgewertet.
- **Nur unter Node.** Der Kern braucht `node:sqlite` und `node:net`. Edge-Runtimes, Bun und Deno werden nicht unterstützt.
- **Kein WebSocket ohne Server.** `attach(server)` braucht den Node-`http.Server`. Route Handler von Next.js kommen an ihn nicht heran. Für Sitzungsereignisse braucht es dort einen eigenen Server (Custom Server).

## Offline-Betrieb

Ein Circuit-Breaker prüft den Lizenzserver regelmäßig:

- Nach `failuresToOffline` fehlgeschlagenen Prüfungen wechselt der Server in den Modus **offline** und teilt das den Clients mit (Nachricht `mode`).
- Nach `successesToOnline` erfolgreichen Prüfungen wechselt er zurück.

Im Offline-Modus gilt:

- **Fortsetzung:**
  - Bestehende Sitzungen laufen weiter. `/auth/offline/token` stellt kurzlebige Tokens aus, die dieser Server signiert, auf Grundlage des letzten zentralen Access-Tokens.
  - Der Client muss dafür einen Nachweis mit dem nicht exportierbaren Schlüssel unterschreiben, der an die Sitzung gebunden ist (`ofk`). Ein gestohlenes Token allein nützt deshalb nichts.
  - Eine Sitzung darf höchstens `offlineSessionMaxAgeSeconds` nach ihrer Anmeldung weiterlaufen.
- **Offline-Anmeldung** (`offlineLogin: true` und für den Kunden beim Lizenzserver eingeschaltet):
  - Benutzer, die sich **schon einmal online an diesem Server angemeldet haben**, können sich mit ihrem Passwort anmelden.
  - Das Passwort wird gegen den lokalen Passwortspeicher geprüft: argon2id mit eigenem Salt pro Eintrag, verschlüsselt mit AES-256-GCM unter einem Schlüssel, der aus `offlineStoreKey` abgeleitet ist, und gebunden an die UUID dieses Servers und das `sub` des Benutzers.
  - Der Speicher enthält nur Benutzer, die mit diesem Server verknüpft sind. Deaktivierte Accounts und geänderte Passwörter kommen über den Account-Sync an.
  - Eine Offline-Anmeldung verdrängt die anderen bekannten Sitzungen des Benutzers auf diesem Server.
  - **Zentraler Schalter:** Wirksam ist die Offline-Anmeldung nur, wenn auch `client.offlineLogin` beim Lizenzserver an ist. Der Kunden-Server übernimmt den Schalter aus dem jeweils neuesten Signal: dem Claim `offline_login` der Lease (signiert, auch offline verfügbar), dem Feld `offline_login` in der Antwort einer Online-Anmeldung, und einem `403 offline_login_disabled` beim Account-Sync. Der zuletzt bekannte Wert gilt auch nach einem Neustart. Ohne jedes Signal, etwa bei einem älteren Lizenzserver ohne den Claim, folgt der Server nur seiner Option.
  - **Zentral ausgeschaltet:** Der Server löscht alle gespeicherten Prüfwerte und meldet den Widerspruch einmal im Log, spätestens nach dem nächsten Lease-Abruf (`leaseFetchIntervalSeconds`) oder Account-Sync. Offline-Anmeldungen scheitern dann mit `central_login_unavailable`, bestehende Sitzungen laufen über die Fortsetzung weiter. Wird der Schalter wieder eingeschaltet, speichert die nächste Online-Anmeldung eines Benutzers ihn wieder, ein Neustart ist nicht nötig.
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

Das [Konfigurationshandbuch](../../docs/configuration.md#4-kunden-server-stvischerauth-server) beschreibt die Optionen im Zusammenhang: welche Werte zum Lizenzserver passen müssen, wie die Timer zusammenspielen, wie man Umgebungsvariablen übersetzt, und Beispielkonfigurationen.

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
| `offlineStoreKey` | Pflicht mit `offlineLogin`, außer mit eigenem `credentialStore` | Mindestens 16 Zeichen, empfohlen 32 Zufallsbytes. Nicht im `stateDir` ablegen |
| `credentialStore` | SQLite | Eigener Adapter (siehe oben) |
| `redisUrl` | keiner | Gemeinsamer Zustand für mehrere Instanzen |
| `rateLimits` | Account 10/min, IP 30/min | Rate-Limits des Anmeldeformulars (Offline-Anmeldungen eingeschlossen), siehe unten |
| `trustedProxies` | `[]` | Reverse-Proxys, deren `X-Forwarded-For` geglaubt wird: IP-Adressen, CIDR-Bereiche (`10.0.0.0/8`) oder `loopback`. Siehe [Client-IP](#client-ip-hinter-einem-reverse-proxy) |
| `loginForm` | | Gestaltung des Formulars: `{ title, css, logoUrl }`, siehe unten |
| `allowInsecureLocalhost` | `false` | Nur für die Entwicklung: `http://` auf `*.localhost` erlauben. Schreibt eine Warnung ins Log |
| `log` | Konsole | `(...args) => void`. Bekommt alle Meldungen des Pakets, Fehlerobjekte eingeschlossen. Der Standard schreibt sie mit Zeitstempel und `[auth-server]` über `console.log` |
| `fetch` | `globalThis.fetch` | Eine Funktion mit der Signatur von `fetch`. Damit ruft das Paket den Lizenzserver auf, z. B. über einen Proxy oder mit eigenem TLS-Agent. Jeder Aufruf bekommt ein `signal` mit `healthCheck.timeoutMs` und muss es beachten. Netzwerkfehler, Timeouts, `404` und `5xx` gelten als „Lizenzserver nicht erreichbar“ |

**`rateLimits`** hat die Form `{ account: { max, windowSeconds }, ip: { max, windowSeconds } }`. Es genügt, einen Teil anzugeben, der Rest kommt aus den Standardwerten:

```js
rateLimits: { ip: { max: 100 } } // 100 Versuche pro IP und Minute, Account bleibt bei 10 pro Minute
```

`account` zählt pro E-Mail-Adresse, `ip` pro Benutzeradresse nach `trustedProxies`. Wer ein Limit überschreitet, sieht das Formular mit `429`, bis das Zeitfenster abgelaufen ist.

**`loginForm`** gestaltet das Anmeldeformular unter `/auth/authorize`:

| Feld | Standard | Bedeutung |
| --- | --- | --- |
| `title` | `Sign in` | Seitentitel und Überschrift. Wird escaped |
| `css` | | Eigene Regeln, die nach dem Standard-CSS in einem `<style>`-Element stehen und es so überschreiben. Die Klassen sind `.error` und `.notice`, die Elemente `main`, `h1`, `label`, `input`, `button` und `img`. Wird **nicht** escaped: nur eigenes CSS eintragen, nie Benutzereingaben |
| `logoUrl` | | Bild über der Überschrift. Erlaubt sind beliebige URLs und `data:`-URIs. Die Content-Security-Policy der Seite lässt Bilder von überall zu |

Die Texte des Formulars sind auf Englisch und lassen sich nicht konfigurieren.

### Prüfungen beim Start

`createAuthServer()` und `resolveOptions()` prüfen die Optionen, bevor irgendetwas startet. Bei einem Fehler werfen sie einen `ConfigurationError`. Dessen `message` nennt das Problem, `option` den Namen der Option.

- `serverId`, `issuer`, `audience`, `clientId`, `clientSecret` und `stateDir` müssen gesetzt sein, und `serverId` muss eine UUID sein. Sie wird klein geschrieben gespeichert.
- `issuer`, `publicUrl` und jeder Eintrag von `redirectUris` müssen absolute `https://`-Adressen sein. `http://` ist nur für `*.localhost` erlaubt und nur mit `allowInsecureLocalhost: true`. `audience` selbst wird nicht geprüft, nur als Standard für `publicUrl`.
- `trustedProxies` muss ein Array aus IP-Adressen, CIDR-Bereichen oder `loopback` sein.
- Diese Werte müssen positive Zahlen sein: die Lebensdauern (`accessTokenTtlSeconds`, `offlineTokenTtlSeconds`, `authorizationCodeTtlSeconds`), die Intervalle (`leaseFetchIntervalSeconds`, `accountSyncIntervalSeconds`), `offlineSessionMaxAgeSeconds`, `reauthGraceSeconds`, `healthCheck.intervalSeconds`, `failuresToOffline`, `successesToOnline` und beide Werte in `webSocket`. `healthCheck.timeoutMs`, `leewaySeconds` und `jwksRefetchMinIntervalSeconds` werden nicht geprüft.
- `offlineStoreKey` muss mindestens 16 Zeichen haben, wenn er gesetzt ist.

```js
import { resolveOptions, ConfigurationError } from '@stvischer/auth-server';

try {
  resolveOptions(options);
} catch (error) {
  if (error instanceof ConfigurationError) console.error(`Option ${error.option}: ${error.message}`);
  throw error;
}
```

Der Lizenzserver wird beim Start nicht aufgerufen. Ob er erreichbar ist und die Zugangsdaten stimmen, zeigt erst `GET /auth/status` (siehe [Gegenstück beim Lizenzserver](#gegenstück-beim-lizenzserver)).

Umgebungsvariablen liest das Paket selbst nicht. Wie man sie in Optionen übersetzt, zeigt [`sandbox/customer-server/config.mjs`](../../sandbox/customer-server/config.mjs).

### Timer

| Option | Standard | Was sie steuert |
| --- | --- | --- |
| `accessTokenTtlSeconds` | 300 | Lebensdauer des Access-Tokens beim Lizenzserver. Bestimmt, wie lange Widerrufe aufbewahrt werden |
| `offlineTokenTtlSeconds` | 900 | Lebensdauer der Offline-Access-Tokens |
| `leaseFetchIntervalSeconds` | 3600 | Erneuerung der Lease im Online-Betrieb |
| `accountSyncIntervalSeconds` | = Lease-Intervall | Account-Sync im Online-Betrieb |
| `healthCheck.intervalSeconds` | 15 | Zustandsprüfung des Lizenzservers |
| `healthCheck.failuresToOffline` / `successesToOnline` | 3 / 2 | Hysterese des Moduswechsels |
| `healthCheck.timeoutMs` | 5000 | Timeout jedes einzelnen Aufrufs an den Lizenzserver: Zustandsprüfung, Weiterleitung von Anmeldung, Refresh und Logout, Lease und Sync. Die Weiterleitung einer Anmeldung schließt die Passwortprüfung beim Lizenzserver ein, daher nicht zu knapp wählen |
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
