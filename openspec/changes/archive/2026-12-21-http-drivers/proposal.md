# Proposal

## Why

`@stvischer/auth-server` funktioniert nur mit reinem Node-`http`. Die Spec verspricht „schlanke Adapter für die unterstützten Web-Frameworks“, aber die erste Änderung hat sie zurückgestellt (Design Q1). Kunden mit Express, Fastify, Koa oder einem Fetch-API-Framework (Hono, Next.js Route Handler) müssen `handle`, `verifyRequest` und `attach` von Hand verdrahten. Dabei entstehen zwei Probleme:

- **Request-Bodys.** Body-Parser, die vorher laufen, hinterlassen `handle` einen leeren Stream.
- **Client-IP.** Die Proxy-Einstellungen des Frameworks weichen von `trustedProxies` ab. Davon hängen das Rate-Limit und die an den Lizenzserver gemeldete IP ab.

Die Sandbox zeigt nur den Weg mit reinem `http`. Der Pilot ist der richtige Zeitpunkt, diese Lücke zu schließen, bevor Kunden eigenen Verbindungscode schreiben.

## What Changes

- **Eine framework-neutrale Request/Response-Schicht im Kern.** Die Auth-Endpunkte und `verifyRequest` arbeiten auf einem kleinen neutralen Request (Methode, URL, Header, Remote-Adresse, roher oder schon geparster Body) und liefern eine neutrale Response zurück. Die API für reines `http` (`handle`, `verifyRequest`, `attach`) bleibt, wie sie ist, und wird zum ersten Treiber auf dieser Schicht. Für bestehende Nutzer bricht nichts.
- **Vier Treiber, als Subpath-Exports** von `@stvischer/auth-server`:
  - `/express`: Express-5-Middleware, die `/auth/*` einhängt, und ein Routenschutz `requireAuth()`.
  - `/fastify`: ein Fastify-5-Plugin mit den Routen und einem `requireAuth`-preHandler.
  - `/koa`: Koa-Middleware und ein Schutz `requireAuth()`.
  - `/fetch`: ein Handler `(Request) => Response | null` und `requireAuth` für Web-Standard-Frameworks unter Node, dazu ein Hono-Helfer.
  - Die Frameworks sind optionale Peer-Dependencies. Der Kern importiert sie nie.
- **Unter jedem Treiber dasselbe Verhalten.** Statuscodes, Header, Bodys, das Body-Limit von 64 KiB, die Content-Type-Regeln, die `WWW-Authenticate`-Challenges und die Ermittlung der Client-IP über `trustedProxies` entsprechen Byte für Byte dem Kern mit reinem `http`. Proxy-Einstellungen der Frameworks werden ignoriert.
- **Der WebSocket für Sitzungsereignisse unter jedem Treiber**, angehängt an den Node-`http.Server` unter dem Framework. Upgrades auf anderen Pfaden bleiben anderen Listenern überlassen, etwa `@fastify/websocket` oder `socket.io`.
- **Eine gemeinsame Konformitäts-Testsuite**, die dieselben Szenarien für Endpunkte und Routenschutz gegen jeden Treiber laufen lässt.
- **Dokumentation.** Das README bekommt einen Abschnitt pro Framework, und aus dem CHANGELOG verschwindet „There are no framework adapters yet“.

## Capabilities

### New Capabilities
- `framework-drivers`: wie sich `@stvischer/auth-server` in Express, Fastify, Koa und Fetch-API-Frameworks einfügt. Dazu gehören das Einhängen der Auth-Endpunkte, der Routenschutz, das Lesen von Bodys, die ein Framework schon geparst hat, die Ermittlung der Client-IP, das Anhängen des WebSockets für Sitzungsereignisse und dasselbe Verhalten wie beim Kern mit reinem `http`.

### Modified Capabilities
- `server-integration`: Die Anforderung „Framework-neutral core with adapters“ nennt jetzt die unterstützten Frameworks und verlangt, dass sich die Adapter wie der Kern verhalten.

## Impact

- **server-integration:** ein neues internes Modul für neutrale Requests und Responses, `handle`/`verifyRequest` darauf umgestellt, `readBody` nimmt auch geparste Bodys an, und neue Dateien `src/drivers/{express,fastify,koa,fetch}.js` mit Typdeklarationen.
  - `package.json` bekommt Subpaths in `exports` und optionale `peerDependencies` (`express@^5`, `fastify@^5`, `koa@^2 || ^3`, `hono@^4 || ^5`), dazu devDependencies für die Tests.
- **Tests:** eine Konformitäts-Testsuite für die Treiber in `packages/server-integration/test/`. Der Installationstest importiert außerdem jeden Subpath aus dem gepackten Tarball.
- **Dokumentation:** README und CHANGELOG des Pakets. `docs/protocol.md` ändert sich nicht, weil das Protokoll auf der Leitung gleich bleibt.
- **Unverändert:** der Lizenzserver, der Client und die Sandbox, die als Referenz bewusst bei reinem `http` bleibt.
