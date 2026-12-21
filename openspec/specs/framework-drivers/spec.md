# framework-drivers Specification

## Purpose

Ermöglicht einem Kunden-Server auf Basis von Express, Fastify, Koa oder einem Fetch-API-Framework, `@stvischer/auth-server` ohne eigenen Verbindungscode zu nutzen, mit genau dem Verhalten des Kerns mit reinem Node-`http`.

## Requirements

### Requirement: Unterstützte Frameworks
Die Server-Integration MUSS (SHALL) Treiber für Express 5, Fastify 5, Koa (2 und 3) und Fetch-API-Handler unter Node mitliefern. Jeder Treiber MUSS (SHALL) über einen eigenen Subpath des Pakets importierbar sein. Die Installation und der Import des Pakets oder eines Treibers DÜRFEN NICHT (SHALL NOT) ein Framework installieren oder laden.

#### Scenario: Import eines Treibers
- **WHEN** ein Kunde den Express-Treiber über seinen Subpath in einem Projekt mit installiertem Express importiert
- **THEN** gelingt der Import, und kein anderes Framework wird geladen

#### Scenario: Paket ohne Frameworks
- **WHEN** das Paket in ein Projekt ohne eines der Frameworks installiert wird
- **THEN** lassen sich der Haupteinstiegspunkt und jeder Treiber-Subpath fehlerfrei importieren

### Requirement: Auth-Endpunkte durch den Treiber eingehängt
Jeder Treiber MUSS (SHALL) alle Auth-Endpunkte des Kunden-Servers (`/auth/authorize`, `/auth/token`, `/auth/offline/token`, `/auth/logout`, `/auth/status`, `/auth/backchannel-logout`) unter ihrem Protokollpfad bedienen. Anfragen an alle anderen Pfade MÜSSEN (SHALL) unverändert an die Anwendung weitergehen.

#### Scenario: Auth-Route
- **WHEN** ein Browser `GET /auth/authorize` auf einem Express-, Fastify-, Koa- oder Fetch-API-Server mit dem Treiber aufruft
- **THEN** wird das Anmeldeformular genau so ausgeliefert wie vom Kern mit reinem `http`

#### Scenario: Anwendungsroute
- **WHEN** eine Anfrage an `/api/orders` den Treiber erreicht
- **THEN** beantwortet der Treiber sie nicht, und der eigene Handler der Anwendung läuft

#### Scenario: Falsche Methode auf einem Auth-Pfad
- **WHEN** eine Anfrage `DELETE /auth/token` verwendet
- **THEN** lautet die Antwort `405` mit `{"error":"method_not_allowed"}`, wie vom Kern

### Requirement: Gleiche Antworten unter allen Treibern
Bei gleicher Anfrage und gleichem Zustand MUSS (SHALL) jeder Treiber denselben Statuscode, denselben Body und dieselben auth-relevanten Header liefern wie der Kern mit reinem `http`. Diese Header sind `content-type`, `cache-control`, `pragma`, `location`, `www-authenticate` und die Sicherheitsheader des Anmeldeformulars. Der Fehler-Handler eines Frameworks DARF NICHT (SHALL NOT) eine Auth-Antwort ersetzen.

#### Scenario: Fehlerantwort
- **WHEN** `POST /auth/token` mit einem nicht unterstützten `grant_type` über einen beliebigen Treiber gesendet wird
- **THEN** lautet die Antwort `400` mit `{"error":"unsupported_grant_type", ...}` und `cache-control: no-store`, genau wie vom Kern

#### Scenario: Header des Anmeldeformulars
- **WHEN** das Anmeldeformular über einen beliebigen Treiber ausgeliefert wird
- **THEN** trägt es die `content-security-policy` des Kerns, `x-frame-options: DENY` und `referrer-policy: no-referrer`

### Requirement: Vom Framework geparste Request-Bodys
Ein Treiber MUSS (SHALL) Auth-Anfragen annehmen, gleich ob ein Body-Parser des Frameworks den Body schon gelesen hat oder nicht. Ist der Body-Stream noch ungelesen, MÜSSEN (SHALL) das Limit von 64 KiB und die Content-Type-Regeln des Kerns gelten. Wurde er schon zu einem Objekt geparst, MUSS (SHALL) der Treiber dieses Objekt verwenden.

#### Scenario: Express mit JSON-Body-Parser
- **WHEN** eine Express-App `express.json()` und `express.urlencoded()` vor dem Treiber registriert und ein Client an `/auth/token` POSTet
- **THEN** gelingt die Token-Anfrage so, als wäre kein Parser installiert

#### Scenario: Zu großer Body
- **WHEN** ein ungeparster Body über 64 KiB über einen beliebigen Treiber an einen Auth-Endpunkt gePOSTet wird
- **THEN** lautet die Antwort `413` mit `error: "invalid_request"`

### Requirement: Routenschutz
Jeder Treiber MUSS (SHALL) einen Schutz bereitstellen, der das Bearer-Token einer Anfrage nach denselben Regeln wie `verifyRequest` prüft. Bei Erfolg MUSS (SHALL) der Schutz die Claims des Tokens an der im Framework üblichen Stelle für Request-Zustand an den nächsten Handler übergeben. Bei Misserfolg MUSS (SHALL) er die Anfrage mit der unveränderten Ablehnung des Kerns beenden.

#### Scenario: Gültiges Token
- **WHEN** eine geschützte Route eine Anfrage mit gültigem Access-Token erhält
- **THEN** läuft der Handler der Route und kann `sub`, `sid`, `customer_id`, `license_id` und `scope` aus dem Request-Zustand lesen

#### Scenario: Widerrufene Sitzung
- **WHEN** eine geschützte Route ein Token erhält, dessen `sid` widerrufen wurde
- **THEN** lautet die Antwort `401` mit `WWW-Authenticate: Bearer error="session_revoked"` und dem JSON-Body des Kerns, und der Handler der Route läuft nicht

#### Scenario: Fehlendes Token
- **WHEN** eine geschützte Route eine Anfrage ohne `Authorization`-Header erhält
- **THEN** lautet die Antwort `401` mit `error="invalid_token"`, und der Handler der Route läuft nicht

### Requirement: Client-IP unabhängig vom Framework
Unter jedem Treiber MUSS (SHALL) die Client-IP, die für das Rate-Limit verwendet und an den Lizenzserver gemeldet wird, allein aus der Remote-Adresse der Verbindung und aus `X-Forwarded-For` gemäß der Option `trustedProxies` ermittelt werden. Proxy-Einstellungen des Frameworks wie Express `trust proxy` oder Fastify `trustProxy` DÜRFEN NICHT (SHALL NOT) darauf Einfluss haben.

#### Scenario: Express mit trust proxy, ohne trustedProxies
- **WHEN** eine Express-App `trust proxy` auf `true` setzt, `trustedProxies` leer ist und ein Client ein gefälschtes `X-Forwarded-For` schickt
- **THEN** zählt das Rate-Limit der Anmeldung die Remote-Adresse der Verbindung, nicht die gefälschte

#### Scenario: Fetch-Handler ohne Socket
- **WHEN** der Fetch-API-Treiber ohne eine Möglichkeit verwendet wird, die Remote-Adresse der Verbindung zu lesen
- **THEN** verweigert der Treiber den Start mit einem Fehler, der die fehlende Option nennt, statt alle Benutzer unter einer Adresse zu drosseln

### Requirement: WebSocket für Sitzungsereignisse unter jedem Treiber
Jeder Treiber MUSS (SHALL) es dem Kunden ermöglichen, den WebSocket für Sitzungsereignisse (`/auth/events`) an den Node-HTTP-Server unter dem Framework anzuhängen. Upgrade-Anfragen für andere Pfade MÜSSEN (SHALL) anderen Listenern überlassen bleiben.

#### Scenario: Fastify mit eigenen WebSocket-Routen
- **WHEN** eine Fastify-App den Treiber verwendet und zusätzlich eine eigene WebSocket-Route unter `/ws` bedient
- **THEN** werden Verbindungen zu `/auth/events` von der Integration bedient und Verbindungen zu `/ws` von der App

#### Scenario: Widerruf erreicht eine Framework-App
- **WHEN** eine mit `/auth/events` auf einem Koa-Server verbundene Sitzung über den Back-Channel widerrufen wird
- **THEN** erhält der Socket `session.revoked` und wird mit Code 4001 geschlossen, wie auf dem Server mit reinem `http`
