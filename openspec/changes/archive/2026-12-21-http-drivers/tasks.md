# Tasks

## 1. Neutrale Request/Response-Schicht im Kern (Design D1–D3)

- [x] 1.1 `readBody` in `src/http-util.js` so ändern, dass es eine `BodySource` nimmt (`{ stream }`, `{ buffer }`, `{ parsed }`). Für Streams und Buffer bleiben die Regeln für 64 KiB, JSON/urlencoded und 415. Unit-Tests für alle drei Quellen, für einen zu großen Buffer und einen nicht unterstützten Content-Type ergänzen und mit `npm test -w packages/server-integration` prüfen
- [x] 1.2 `clientIp` zu `clientIp({ remoteAddress, headers }, trustedProxies)` ändern und die Aufrufer umstellen. Prüfen, dass `test/client-ip.test.js` mit unveränderten Assertions besteht
- [x] 1.3 Die Routen in `src/auth-server.js` so umschreiben, dass jede aus einem neutralen Request `{ status, headers, body }` zurückgibt, statt in `res` zu schreiben. Das betrifft `showForm`, `redirectWith`, die Aufrufer von `sendJson`/`sendError` und die Status-Route. Ein internes `dispatch(neutralRequest)` ergänzen, das Routing, 405, `HEAD /auth/status` und die Fehlerabbildung übernimmt. Prüfen, dass `online.test.js`, `offline.test.js` und `index.test.js` ohne Änderung ihrer Assertions bestehen
- [x] 1.4 `handle(req, res)` als Treiber für reines `http` auf `dispatch` neu aufbauen und `verifyAuthorization(headerValue)` neben `verifyRequest(req)` ergänzen. Die neue Funktion exportieren und die Typen neu erzeugen. Mit `npm run typecheck` und den vorhandenen Tests prüfen
- [x] 1.5 Dem Events-Hub (`src/events-ws.js`) `accept(ws, req)` mit der heutigen Verbindungslogik hinzufügen und es aus `attach` verwenden. Prüfen, dass die vorhandenen WebSocket-Tests bestehen, und einen Test ergänzen, der `accept` mit einem außerhalb von `attach` erzeugten Socket aufruft

## 2. Konformitäts-Testsuite und Paketierung (Design D7, D8)

- [x] 2.1 Die Subpath-`exports` (`./express`, `./fastify`, `./koa`, `./fetch`), die optionalen `peerDependencies` mit `peerDependenciesMeta` und die devDependencies für die Tests (`express@^5`, `fastify@^5`, `@fastify/websocket`, `koa`, `@koa/bodyparser`, `hono`, `@hono/node-server`) in `packages/server-integration/package.json` eintragen. `npm install` ausführen und prüfen, dass `npm ls -w packages/server-integration` sie auflöst
- [x] 2.2 `test/drivers.test.js` schreiben: die Szenarien aus Design D8 als Daten, eine Referenz mit reinem `http` und ein Vergleich von Status, Body und der Header-Liste der Spec. Prüfen, dass die Suite mit dem `http`-Treiber als Referenz und als Prüfling besteht
- [x] 2.3 `test/install/install.test.mjs` so erweitern, dass jeder Treiber-Subpath aus dem gepackten Tarball in einem Projekt ohne installierte Frameworks importiert wird. Mit `npm run test:install` prüfen

## 3. Express-Treiber

- [x] 3.1 `src/drivers/express.js` mit `expressAuth(auth)` → `{ routes, requireAuth, attach }` umsetzen. Der Treiber vergleicht `req.originalUrl`, wählt die Body-Quelle nach dem Stream-Zustand (Design D2), nimmt die Client-IP aus `req.socket.remoteAddress`, schreibt über `writeHead`/`end`, setzt `req.auth` bei geschützten Anfragen und antwortet `400 invalid_request` auf einen gelesenen, aber nicht geparsten Body. Prüfen, dass die Konformitäts-Testsuite für Express besteht: mit und ohne `express.json()`/`express.urlencoded()`, mit `trust proxy: true` und gefälschtem `X-Forwarded-For` und mit geleertem Stream
- [x] 3.2 Den Express-Treiber im README des Pakets dokumentieren: das Beispiel, das Einhängen an der Wurzel und vor Body-Parsern, `req.auth`. Prüfen, dass das README-Beispiel wie geschrieben gegen die Lizenzserver-Attrappe läuft

## 4. Koa-Treiber

- [x] 4.1 `src/drivers/koa.js` mit `koaAuth(auth)` → `{ routes, requireAuth, attach }` umsetzen. Der Treiber vergleicht `ctx.path`, wählt die Body-Quelle nach dem Stream-Zustand oder einem geparsten `ctx.request.body`, nimmt die Client-IP aus `ctx.req.socket.remoteAddress`, setzt den Body vor dem Status (Design D4) und setzt `ctx.state.auth` bei geschützten Anfragen. Prüfen, dass die Konformitäts-Testsuite für Koa 3 mit und ohne `@koa/bodyparser` besteht, einschließlich der 303-Weiterleitung, 405 und des Widerrufs über den WebSocket
- [x] 4.2 Den Koa-Treiber im README dokumentieren. Prüfen, dass das Beispiel wie geschrieben läuft

## 5. Fastify-Treiber

- [x] 5.1 `src/drivers/fastify.js` mit dem Plugin `fastifyAuth` (`skip-override`) umsetzen. Es dekoriert `request.auth` und `app.requireAuth`, registriert die Routen in einem Kind-Kontext mit `removeAllContentTypeParsers()` und einem Auffang-Parser für Buffer (64 KiB) und bildet das 413 von Fastify über einen gekapselten Fehler-Handler auf den Fehler des Kerns ab. Prüfen, dass die Konformitäts-Testsuite für Fastify 5 besteht, einschließlich 413, und dass eine JSON-Route der App außerhalb des Plugins weiterhin JSON parst
- [x] 5.2 Den WebSocket bei der Registrierung an `fastify.server` hängen (abschaltbar mit `webSocket: false`), oder, wenn `fastify.websocketServer` existiert, `GET /auth/events` als Route mit `{ websocket: true }` registrieren, die `hub.accept` aufruft. Das Spec-Szenario „Fastify mit eigenen WebSocket-Routen“ prüfen, mit `@fastify/websocket`, das `/ws` neben `/auth/events` bedient
- [x] 5.3 Den Fastify-Treiber im README dokumentieren, einschließlich des Falls `@fastify/websocket`. Prüfen, dass das Beispiel wie geschrieben läuft

## 6. Fetch-/Hono-Treiber

- [x] 6.1 `src/drivers/fetch.js` mit `fetchAuth(auth, { remoteAddress })` → `{ handle(request) → Response | null, requireAuth(request), attach }` umsetzen. Der Treiber liest den Body mit einer schrittweisen Grenze von 64 KiB. Ohne `remoteAddress` wirft die Factory einen `ConfigurationError`, der die Option nennt. Prüfen, dass die Konformitäts-Testsuite mit einem einfachen `fetch`-Handler über `@hono/node-server` besteht und dass ein Unit-Test die fehlende Option abdeckt
- [x] 6.2 `honoAuth(auth)` → `{ routes, requireAuth, attach }` ergänzen. Es nimmt die IP aus `c.env.incoming.socket.remoteAddress` und legt die Claims unter `c.get('auth')` ab. Prüfen, dass die Konformitäts-Testsuite für Hono auf `@hono/node-server` besteht, einschließlich des Widerrufs über den WebSocket
- [x] 6.3 Den Fetch- und den Hono-Treiber im README dokumentieren, einschließlich der Angabe von `remoteAddress` auf Plattformen ohne Socket (Next.js Route Handler). Prüfen, dass das Hono-Beispiel wie geschrieben läuft

## 7. Release Notes und abschließende Prüfungen

- [x] 7.1 Den Satz im README („Der Kern arbeitet mit reinem Node-`http`…“) so ändern, dass er die Treiber nennt. Die Treiber in einem neuen, noch nicht veröffentlichten Abschnitt von `packages/server-integration/CHANGELOG.md` aufführen und „There are no framework adapters yet“ ersetzen. Mit `npm run format:check` prüfen
- [x] 7.2 `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:contract`, `npm run test:e2e` und `npm run test:install` ausführen und prüfen, dass alle bestehen
- [x] 7.3 `openspec validate http-drivers --strict` ausführen und prüfen, dass es weder Fehler noch Warnungen meldet

## Workflow follow-up

- Die Änderung nach dem Review mit `/opsx:archive` archivieren und prüfen, dass `openspec/specs/framework-drivers/spec.md` existiert und die server-integration-Anforderung „Framework-neutral core with adapters“ so lautet wie im Delta.
