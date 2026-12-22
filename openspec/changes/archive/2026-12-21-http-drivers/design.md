# Design

## Context

Die Motivation steht in proposal.md, das geforderte Verhalten in `specs/framework-drivers/spec.md`. Der heutige Code hat diese Eigenschaften:

- **Antworten schreiben.** `createAuthServer` (`src/auth-server.js`) routet nach `` `${req.method} ${pathname}` ``. Jede Route schreibt über `sendJson`, `sendHtml` und `redirectWith` (`src/http-util.js`) direkt in eine Node-`ServerResponse`. Fehler werden in einem einzigen `try/catch` in `handle` zu Antworten.
- **Node-Request-Objekte.** `readBody(req)` liest den Stream als Async-Iterable, erzwingt 64 KiB und nimmt JSON oder urlencoded an. `clientIp(req, trustedProxies)` liest `req.socket.remoteAddress` und `req.headers['x-forwarded-for']`. `verifyRequest(req)` liest nur `req.headers.authorization`.
- **WebSocket.** `hub.attach(server)` hängt einen `upgrade`-Listener an, der andere Pfade als `/auth/events` ignoriert.
- **Vorgesehener Einstieg.** Das zurückgegebene Objekt hat schon `internals`, dokumentiert als „für Tests und Adapter“.
- **Rahmenbedingungen.** Node ≥ 22.5. Das Paket darf nichts aus den Nachbarpaketen importieren. Die Typen entstehen mit `tsc` aus JSDoc. Der Kern nutzt `node:sqlite` und `node:net`, daher läuft jeder Treiber nur unter Node, auch der Fetch-Treiber.

## Goals / Non-Goals

**Goals:**
- Ein einziger Codepfad für jede Auth-Entscheidung. Treiber übersetzen nur zwischen ihrem Framework und dem Kern.
- Keine inkompatible Änderung an der API für reines `http` (`handle`, `verifyRequest`, `attach`).
- Treiber laden keinen Framework-Code, daher schlägt ihr Import nie fehl.

**Non-Goals:**
- Laufzeiten außer Node (Bun, Deno, Cloudflare Workers, die Edge-Runtime von Next.js). Der Kern läuft dort nicht.
- Ein konfigurierbares Mount-Präfix. Das Protokoll legt `/auth/*` fest, die Client-Bibliothek setzt es voraus, und das `htu` des Offline-Nachweises wird aus `publicUrl` + `/auth/offline/token` gebildet.
- NestJS, Hapi und andere Frameworks. NestJS auf Express oder Fastify kann diese Treiber über seinen Adapter nutzen. Weitere können später folgen.
- Änderungen an der Sandbox. Sie bleibt als Referenz bei reinem `http`.

## Decisions

### D1. Eine neutrale Request/Response-Schicht, Routen geben Antworten zurück

Die Routen schreiben nicht mehr in `res`. Jede gibt eine neutrale Antwort `{ status, headers, body }` zurück, wobei `body` ein String, ein Buffer oder null ist. Jede nimmt einen neutralen Request entgegen:

```
{ method, path, query: URLSearchParams, headers: Record<kleingeschrieben, string>,
  remoteAddress: string | null, body: BodySource }
```

Der Kern bekommt einen internen Einstiegspunkt, `dispatch(neutralRequest) → neutralResponse | null`, wobei null „kein Auth-Pfad“ bedeutet. Er übernimmt das Routing, die 405-Regel, `HEAD /auth/status` und die Abbildung von Fehlern auf Antworten. `handle(req, res)` wird zum Treiber für reines `http`: Es wandelt `req` um, ruft `dispatch` auf und schreibt das Ergebnis. `verifyRequest(req)` behält seine Signatur, und daneben bekommt der Kern `verifyAuthorization(headerValue)`, das die Treiber aufrufen.

- *Alternative:* jedem Node-basierten Treiber das rohe `req`/`res` geben (`request.raw`, `ctx.req`) und `handle` unverändert aufrufen. Das ist für Express, Koa und Fastify billiger. Es umgeht aber die Antwort-Pipeline des jeweiligen Frameworks: Fastify braucht `reply.hijack()`, Koa braucht `ctx.respond = false`, und beides verbirgt den Status vor deren Loggern. Außerdem bliebe der Fetch-Treiber ohne Weg, es sei denn, man fälscht eine `ServerResponse`. Verworfen, damit es nur einen Vertrag für Routen gibt.
- *Alternative:* eine nachgebaute `ServerResponse` nur für den Fetch-Treiber. Verworfen, weil sie zerbrechlich ist (Überladungen von `writeHead`, `headersSent`) und zwei Verträge schaffen würde.

`dispatch` und die neutralen Typen bleiben intern. Öffentlich sind nur `handle`, `verifyRequest`, `verifyAuthorization` und die Treiber.

### D2. Body-Quellen: zuerst der rohe Stream, ein geparstes Objekt als Rückfall

Eine `BodySource` ist eines von drei Dingen:

- `{ stream }`, ein Async-Iterable aus Buffern;
- `{ buffer }`;
- `{ parsed }`, ein einfaches Objekt, das ein Framework-Parser erzeugt hat.

`readBody` nimmt eine `BodySource`. Streams und Buffer laufen durch die heutigen Regeln (64 KiB, JSON oder urlencoded, sonst 415). Ein `parsed`-Objekt wird so verwendet, wie es ist.

Jeder Treiber wählt die Quelle so:

| Treiber | Rohe Quelle | Schon geparst, wenn |
| --- | --- | --- |
| reines `http` | `req` | nie |
| Express | `req`, solange nicht gelesen | der Stream wurde gelesen (`req.readableEnded`) und `req.body` ist ein einfaches Objekt (`express.json/urlencoded`); ein `Buffer` in `req.body` (aus `express.raw`) wird als `{ buffer }` übergeben |
| Koa | `ctx.req`, solange nicht gelesen | der Stream wurde gelesen und `ctx.request.body` ist ein einfaches Objekt (koa-bodyparser, @koa/bodyparser, koa-body) |
| Fastify | `{ buffer }` aus dem eigenen Parser des Plugins | nie (siehe unten) |
| Fetch | `request.arrayBuffer()` mit der 64-KiB-Prüfung | nie |

**Fastify.** Das Routen-Plugin ist gekapselt. Darin ruft das Plugin `removeAllContentTypeParsers()` auf und fügt einen einzigen Auffang-Parser mit `parseAs: 'buffer'` und `bodyLimit: 64 KiB` hinzu. Der Kern parst dann jeden Auth-Body selbst, und die Parser der App außerhalb des Plugins sind nicht betroffen. Fastify beantwortet einen zu großen Body mit einem eigenen 413, bevor die Route läuft. Das Plugin bildet das über seinen gekapselten `setErrorHandler` auf das Fehlerformat des Kerns ab, sodass die Antwort dem 413 des Kerns entspricht.

**Fetch.** Der Treiber liest den Body in einen Buffer und bricht ab, sobald er 64 KiB überschreitet. Ein großer Body wird also nie vollständig gehalten.

Ein geparster Body überspringt die Content-Type- und Größenprüfung des Kerns, weil das Framework schon seine eigenen angewendet hat. Der Kern prüft ohnehin den Typ jedes Felds (`typeof body.x !== 'string'`). Verschachtelte Objekte aus `extended`-urlencoded-Parsern werden daher als `invalid_request` abgelehnt.

### D3. Client-IP aus der Verbindung, nie aus dem Framework

`clientIp` wird zu `clientIp({ remoteAddress, headers }, trustedProxies)`. Jeder Treiber übergibt die Socket-Adresse:

- Express: `req.socket.remoteAddress`;
- Koa: `ctx.req.socket.remoteAddress`;
- Fastify: `request.raw.socket.remoteAddress`.

Treiber übergeben nie `req.ip`, `ctx.ip` oder `request.ip`. Diese folgen Vertrauenseinstellungen des Frameworks, die der Kunde vielleicht aus anderen Gründen gesetzt hat, und die Spec verlangt, dass allein `trustedProxies` entscheidet.

Der Fetch-Treiber hat keinen Socket. Seine Factory verlangt deshalb die Option `remoteAddress: (request, ...args) => string | null`. Fehlt sie, wirft die Factory einen `ConfigurationError`, der die Option nennt (siehe Spec-Szenario). Der Helfer `honoAuth` füllt die Option aus `c.env.incoming.socket.remoteAddress` (`@hono/node-server`), sodass Hono-Nutzer nichts einstellen müssen. Auf Plattformen ohne Socket, etwa Next.js Route Handler, liefert der Kunde die Client-IP-Quelle der Plattform und trägt den Plattform-Proxy wie üblich in `trustedProxies` ein.

### D4. Antworten schreiben, ohne dass das Framework sie umschreibt

- **Express:** Der Treiber schreibt über die Node-Methoden (`res.writeHead`, `res.end`). `res.send` von Express fügt ein `ETag` hinzu und kann `GET /auth/status` bei `If-None-Match` mit `304` beantworten. Außerdem schreibt es den `content-type` bei Buffern um.
- **Koa:** `ctx.status`, `ctx.set(headers)` und `ctx.body`, damit Koa-Middleware wie Logger die Antwort sieht. Der Treiber setzt den Body vor dem Status, weil Koa 204 setzt, wenn der Body `null` wird und kein Status gesetzt war. Die 303-Weiterleitung und die 405-Antwort stehen beide in der Konformitäts-Testsuite.
- **Fastify:** `reply.code(status).headers(headers).send(body)`. Die Bodys sind Strings oder Buffer mit ausdrücklichem `content-type`, daher serialisiert Fastify sie nicht noch einmal.
- **Fetch:** `new Response(body, { status, headers })`.

Jeder Treiber fängt Fehler innerhalb von `dispatch` ab. Kein Auth-Fehler erreicht einen Fehler-Handler des Frameworks (Spec: „Der Fehler-Handler eines Frameworks DARF NICHT (SHALL NOT) eine Auth-Antwort ersetzen“).

### D5. Treiber-API

Jede Treiber-Factory nimmt die Instanz aus `createAuthServer` und liefert drei Dinge:

- das Objekt, mit dem das Framework einhängt;
- `requireAuth`;
- `attach(server)` für den WebSocket.

```js
// Express
import { expressAuth } from '@stvischer/auth-server/express';
const a = expressAuth(auth);
app.use(a.routes);                         // (req, res, next)
app.get('/api/x', a.requireAuth(), (req, res) => req.auth.sub);
a.attach(app.listen(8080));

// Koa
import { koaAuth } from '@stvischer/auth-server/koa';
const a = koaAuth(auth);
app.use(a.routes);                         // ctx.state.auth in geschützten Routen
router.get('/api/x', a.requireAuth(), handler);
a.attach(app.listen(8080));

// Fastify: ein Plugin, hängt den WebSocket selbst an
import { fastifyAuth } from '@stvischer/auth-server/fastify';
await app.register(fastifyAuth, { auth });  // dekoriert request.auth, ergänzt app.requireAuth
app.get('/api/x', { preHandler: app.requireAuth }, handler);

// Fetch / Hono
import { fetchAuth, honoAuth } from '@stvischer/auth-server/fetch';
const a = fetchAuth(auth, { remoteAddress: (req) => ... });
const res = (await a.handle(request)) ?? appHandler(request);
const r = await a.requireAuth(request);    // { ok: true, claims } | { ok: false, response }
const h = honoAuth(auth);                  // h.routes (Middleware), h.requireAuth() setzt c.get('auth')
a.attach(server);                          // der http.Server aus serve() von @hono/node-server
```

- **Express und Koa.** Die Routen vergleichen den vollen Pfad: `req.originalUrl` bei Express, `ctx.path` bei Koa. Ein unter einem Präfix eingehängter Treiber, etwa `app.use('/x', a.routes)`, trifft daher nichts. Das README sagt, dass der Treiber an der Wurzel einzuhängen ist.
- **Fastify.** `fastifyAuth` setzt `Symbol.for('skip-override')`, denselben Mechanismus wie `fastify-plugin`, damit `decorateRequest('auth')` und `app.requireAuth` beim Eltern-Kontext ankommen. Die Routen registriert es in einem Kind-Kontext, wegen der Parser aus D2.
- **Gemeinsamer Schutz.** `requireAuth` ruft in jedem Treiber `verifyAuthorization` auf und schreibt bei Misserfolg das `{ status, headers, body }` des Kerns unverändert.
- **Reines JavaScript.** Die Treiber importieren nichts aus den Frameworks und sind daher reines JS mit JSDoc-Typen. Die Framework-Typen kommen über JSDoc im Stil `import('express')` hinein und werden nur geprüft, wenn ein Nutzer diesen Subpath typprüft.

### D6. Nebeneinander mit anderen WebSockets

`hub.attach(server)` bleibt der Standard: Die Treiber für Express, Koa und Fetch rufen es mit dem Server auf, den der Kunde übergibt. Das Fastify-Plugin hängt sich bei der Registrierung an `fastify.server`, außer es bekommt `webSocket: false`.

`@fastify/websocket` bearbeitet jedes `upgrade` selbst und antwortet mit 404 für Pfade ohne WebSocket-Route. Ein roher Upgrade-Listener würde mit ihm um die Verbindung konkurrieren. Der Hub bekommt deshalb `accept(ws, req)`, die Verbindungslogik aus dem heutigen `connection`-Handler. Findet das Plugin `fastify.websocketServer` (den Decorator, den `@fastify/websocket` hinzufügt), registriert es `GET /auth/events` als Route mit `{ websocket: true }`, die `hub.accept` aufruft, und hängt keinen eigenen Listener an. Der Test für diesen Fall nutzt `@fastify/websocket` als devDependency.

### D7. Paketierung

- `exports` in `package.json` bekommt `./express`, `./fastify`, `./koa` und `./fetch`, jeweils mit `types` und `default`.
- `peerDependencies` nennt die unterstützten Versionsbereiche: `express@^5`, `fastify@^5`, `koa@^2 || ^3`, `hono@^4 || ^5` (Hono 5 erschien während der Umsetzung). Alle sind über `peerDependenciesMeta` optional.
- Keine neuen Laufzeitabhängigkeiten.
- Die Frameworks, `@fastify/websocket`, `@hono/node-server` und ein Body-Parser für Koa werden devDependencies des Pakets, für die Tests.

### D8. Eine Konformitäts-Testsuite für alle Treiber

`test/drivers.test.js` legt seine Szenarien einmal als Daten an. Ein Szenario ist eine Folge von Anfragen mit ihren Vorbedingungen, etwa Online- oder Offline-Modus, eine widerrufene `sid` oder ein installierter Parser. Die Suite lässt jedes Szenario gegen eine Referenz mit reinem `http` und gegen jeden Treiber auf einem echten Socket laufen, mit dem vorhandenen `fake-license-server.js`. Sie prüft, dass Status, Body und die Header aus der Liste der Spec mit denen der Referenz übereinstimmen.

Die Szenarien decken ab:

- jeden Endpunkt;
- 405- und 413-Antworten;
- die Weiterleitung;
- die Header des Anmeldeformulars;
- den Routenschutz mit gültigem, fehlendem und widerrufenem Token;
- gefälschtes `X-Forwarded-For` bei eingeschaltetem trust proxy des Frameworks;
- vorab geparste Bodys;
- den WebSocket, mit einem Widerruf über den Back-Channel.

Weil gegen die Referenz verglichen wird und nicht gegen feste Werte, kann eine spätere Änderung am Kern die Treiber nicht abhängen.

## Risks / Trade-offs

- [Der Umbau aus D1 berührt jede Route des Kerns.] → Die vorhandenen Tests `online`, `offline` und `index` laufen unverändert gegen `handle`, und die Konformitäts-Testsuite läuft obendrauf. Der Umbau kommt zuerst und wird ohne Treiber ausgeliefert.
- [Ein geparster Body umgeht die 64-KiB- und Content-Type-Prüfung des Kerns.] → Stattdessen gelten die Limits des Frameworks (Express: standardmäßig 100 KiB). Das README empfiehlt, den Treiber vor jedem Body-Parser einzuhängen. Die Feldtypen prüft der Kern weiterhin.
- [Ein gelesener Stream ohne brauchbaren geparsten Body, etwa von einem Parser für einen anderen Content-Type oder einer eigenen Middleware, die `req` geleert hat.] → Der Treiber antwortet `400 invalid_request` („request body was consumed before the auth driver“), statt den Body als leer zu behandeln, und meldet das Problem einmal im Log. Der Fall steht in der Konformitäts-Testsuite.
- [Die Erkennung stützt sich auf den Zustand des Node-Streams, nicht auf Parser-Interna wie `req._body` von body-parser.] → Das funktioniert gleich für body-parser 1.x und 2.x und für die Parser von Koa.
- [Ein Fastify-Plugin mit `skip-override` dekoriert die Eltern-Instanz.] → Das ist gewollt (`request.auth`, `app.requireAuth`). Die Routen selbst bleiben gekapselt.
- [`@fastify/websocket` oder Framework-Versionen ändern ihr Verhalten.] → Die unterstützten Bereiche sind in `peerDependencies` festgelegt. Die CI testet gegen die neueste Minor-Version jedes Frameworks.
- [Die IP im Fetch-Treiber hängt vom `remoteAddress`-Callback des Kunden ab.] → Der Callback ist Pflicht, und das README zeigt die Fälle Hono und Next.js. `trustedProxies` entscheidet weiterhin, ob weitergeleitete Header zählen.

## Migration Plan

Eine Migration ist nicht nötig. Bestehende Nutzer von reinem `http` behalten `handle`, `verifyRequest` und `attach` ohne Änderung. Die Auslieferung ist die nächste Alpha von `@stvischer/auth-server`, und ihr CHANGELOG nennt die Treiber. Zurückrollen heißt, die Subpaths nicht zu verwenden. Der Umbau ist intern, daher stellt das Zurücknehmen des Releases den alten Zustand wieder her.

## Open Questions

- Ob die Sandbox für Demos eine optionale Express- oder Hono-Variante des Kunden-Servers bekommen soll. Das lässt sich später klären, weil es weder das Paket noch diese Specs ändert.
