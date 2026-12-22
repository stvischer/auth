# @stvischer/license-server

Der zentrale Lizenzserver ist ein OAuth-2.0-Autorisierungsserver und OpenID-Provider auf Basis des zertifizierten [`oidc-provider`](https://github.com/panva/node-oidc-provider). Er ergänzt ihn um:

- Lizenzen pro Kunde,
- eine Einzelsitzung pro Account,
- Back-Channel-Logout zu den Kunden-Servern,
- Lease und Account-Sync, die die Kunden-Server für den Offline-Betrieb brauchen.

Seine einzigen Clients sind Kunden-Server (`@stvischer/auth-server`). Browser von Endbenutzern sprechen nie direkt mit ihm: Anmeldungen kommen über den **Password-Relay-Grant** aus dem Anmeldeformular des Kunden-Servers. Das vollständige Protokoll steht in [`docs/protocol.md`](../../docs/protocol.md).

Voraussetzungen: Node.js 22.5 oder neuer, eine Datenbank (MariaDB 11.4+, MySQL 8.4+, PostgreSQL 15+ oder SQLite, siehe [Datenbanken](#datenbanken)), optional Redis.

## Betrieb

```sh
export DATABASE_URL=mariadb://license:<passwort>@db:3306/license
export ISSUER=https://license.example.com
export KEYS_DIR=/var/lib/license-server/keys
license-server migrate
license-server seed customers.json --if-empty
license-server start
```

`start` wendet die Migrationen selbst an. Ist `SEED_FILE` gesetzt und die Datenbank leer, spielt `start` diese Datei ein. Der Server stellt bereit:

- OIDC-Discovery und JWKS unter `/.well-known/openid-configuration` und `/jwks`.
- Den Token-Endpunkt `/token` (Password-Relay-Grant und Refresh) sowie die Token-Revocation unter `/token/revocation`.
- Sync-Endpunkte für Kunden-Server: `/sync/lease`, `/sync/accounts`, `/sync/offline-events` und `/session/logout`.
- `/healthz` und Prometheus-Metriken unter `/metrics`:
  - `/metrics` ist ausgeschaltet (404), solange `METRICS_TOKEN` nicht gesetzt ist. Als Option heißt er `metricsToken`. Er muss mindestens 32 Zeichen lang sein, z. B. `openssl rand -hex 32`.
  - Ist er gesetzt, schicken Scraper `Authorization: Bearer <token>` mit.
  - Die Zähler nennen Kunden und Server. Das Token gehört deshalb nicht in öffentliche Konfiguration.

Jeder Aufruf eines Kunden-Servers muss dessen Client-Zugangsdaten (HTTP Basic) und dessen UUID im Header `X-Server-Id` mitschicken.

Im eigenen Code:

```js
import { createLicenseServer } from '@stvischer/license-server';

const server = await createLicenseServer({ issuer, databaseUrl, keysDir, onAlert: (a) => pager.send(a) });
await server.listen(3000);
// beim Herunterfahren: server.close()
```

### Seed-Datei

```json
{
  "customers": [
    {
      "id": "customer-a",
      "name": "Customer A",
      "license": { "status": "active", "expiresAt": null, "maxSessions": 1, "leaseGracePeriodSeconds": 259200 },
      "client": {
        "clientId": "customer-a",
        "clientSecret": "${CUSTOMER_A_SECRET}",
        "audience": "https://app.customer-a.example",
        "backchannelLogoutUri": "https://app.customer-a.example/auth/backchannel-logout",
        "offlineLogin": true
      },
      "accounts": [{ "email": "alice@customer-a.example", "password": "${ALICE_INITIAL_PASSWORD}", "name": "Alice" }]
    }
  ]
}
```

- **Platzhalter:** `${VAR}` wird aus der Umgebung ersetzt, damit keine Geheimnisse in der Datei stehen.
- **Client-Secrets:**
  - Sie werden nur als SHA-256-Hash gespeichert (`sha256:<hex>`). Den Klartext gibt es danach nur noch in der Seed-Umgebung und auf dem Kunden-Server.
  - Migration 2 hasht Secrets, die ältere Versionen im Klartext gespeichert haben.
  - Einen Hash von Hand berechnen: `SELECT CONCAT('sha256:', SHA2('<secret>', 256))`.
- **Accounts:** Das Seeding überspringt Accounts, die schon existieren. Ein Account gehört zu genau einem Kunden.
- **Erneutes Einspielen** lässt, was die CLI verwaltet, unverändert: Status, Ablaufdatum und Kulanzzeit der Lizenz sowie `offlineLogin` setzt die Datei nur beim Anlegen eines Kunden. Name, `maxSessions` und der Client (Secret, Audience, Back-Channel-Adresse) werden aus der Datei aktualisiert.
- Schlüssel, die mit `$` beginnen (etwa `"$comment"`), werden ignoriert.

Alle Felder mit ihren Standardwerten stehen im [Konfigurationshandbuch](../../docs/configuration.md#31-aufbau-der-seed-datei).

### Verwaltungs-CLI

```text
license-server account add <email> --customer <id> --password <pw> [--name <name>]
license-server account password <email> --password <pw>
license-server account disable|enable <email>        # disable beendet die Sitzungen des Accounts
license-server server list [--customer <id>]          # UUIDs der Kunden-Server, erster/letzter Kontakt
license-server server block|unblock <uuid>            # gesperrte Server bekommen 403 server_blocked
license-server license show|suspend|resume <kunde>    # suspend beendet die Sitzungen (Grund license_invalid)
license-server license grace <kunde> <dauer>          # Kulanzzeit der Lease, z. B. 72h
license-server license expire <kunde> <ISO-Datum|now|never>
license-server customer offline-login <kunde> on|off
license-server keys rotate                            # neuer Signaturschlüssel; der alte bleibt für die Überlappung in der JWKS
```

## Verhalten in Kürze

- **Einzelsitzung:**
  - Eine Anmeldung sperrt die Zeile des Accounts (`SELECT … FOR UPDATE`).
  - In derselben Transaktion beendet sie die ältesten Sitzungen über `maxSessions` der Lizenz hinaus (Standard 1, Grund `superseded`) und schreibt die neue Sitzung.
  - Die beendeten Sitzungen kommen in eine transaktionale Outbox.
- **Back-Channel-Logout:**
  - Der Outbox-Worker schickt per POST ein signiertes Logout-Token an jeden betroffenen Kunden-Server.
  - Bei Fehlern wiederholt er mit exponentiell wachsenden Abständen und löst nach mehreren Fehlschlägen einen Alarm aus.
  - Ist Redis konfiguriert, veröffentlicht er das Ereignis zusätzlich dort (`license:session.revoked`).
- **Lizenzprüfung:** Jede Anmeldung und jeder Refresh prüft Account, Kunde und Lizenz. Eine ungültige Lizenz ergibt `license_invalid`. Beim Refresh wird die Sitzung dann außerdem beendet.
- **Refresh-Tokens** werden bei jeder Erneuerung ausgetauscht. Wird ein altes Refresh-Token wiederverwendet, endet die ganze Sitzung (Grund `revoked`).
- **Server-Identität:**
  - Die UUID eines Kunden-Servers wird beim ersten Aufruf registriert und seinem Kunden zugeordnet.
  - Eine neue UUID löst einen Alarm aus.
  - Ebenso eine Uhrzeitabweichung über `clockDriftAlertMs`.
- **Offline-Unterstützung:**
  - eine signierte Lease pro Kunden-Server (`/sync/lease`),
  - die Accounts, die mit diesem Server verknüpft sind (`/sync/accounts`),
  - das Hochladen des Journals nach einem Ausfall (`/sync/offline-events`, die letzte Anmeldung gewinnt).

## Datenbanken

Welche Datenbank der Lizenzserver verwendet, folgt allein aus dem Schema von `DATABASE_URL`:

| Datenbank | Mindestversion | `DATABASE_URL` | Mehrere Instanzen |
| --- | --- | --- | --- |
| MariaDB (InnoDB) | 11.4 | `mariadb://user:pass@host:3306/license` | ja |
| MySQL (InnoDB) | 8.4 | `mysql://user:pass@host:3306/license` | ja |
| PostgreSQL | 15 | `postgres://user:pass@host:5432/license` (auch `postgresql://`) | ja |
| SQLite (`node:sqlite`) | 3.35 | `sqlite:/var/lib/license-server/license.db` | **nein** |

- **MariaDB oder MySQL** erkennt der Lizenzserver an der Serverversion, nicht am Schema. Eine MariaDB hinter `mysql://` funktioniert also weiter. Gegen MySQL ohne TLS braucht der Connector den öffentlichen Schlüssel des Servers: `?allowPublicKeyRetrieval=true` an die URL hängen, oder TLS mit `?ssl=true`.
- **PostgreSQL** braucht das Paket `pg`, das nicht mitinstalliert wird: `npm install pg`. Fehlt es, bricht der Start mit einem Hinweis darauf ab. Ein anderes Schema als `public` lässt sich über die URL setzen (`?options=-csearch_path%3Dlicense`).
- **SQLite** ist für Entwicklung, Tests und kleine Installationen mit **genau einer** Instanz gedacht. Alle Zugriffe laufen nacheinander, mehrere Instanzen auf derselben Datei werden nicht unterstützt. Die Datei wird beim ersten Start angelegt. Relative Pfade (`sqlite:data/license.db`) gelten ab dem Arbeitsverzeichnis, `sqlite::memory:` hält alles im Speicher. `node:sqlite` ist ab Node.js 22.13 ohne Flag verfügbar (vorher mit `--experimental-sqlite`).
- Ist der Datenbankserver älter als die Mindestversion, bricht der Start vor jeder Migration ab.
- Zeitstempel werden unabhängig von der Zeitzone des Hosts und der Datenbank in UTC gespeichert.
- Ein Umzug bestehender Daten von einer Datenbank in eine andere ist nicht vorgesehen.

## Mehrere Instanzen

Mehrere Instanzen hinter einem Load-Balancer brauchen dieselbe Datenbank (MariaDB, MySQL oder PostgreSQL), dasselbe `KEYS_DIR` und dieselben Werte für `ISSUER` und die Timer. Redis ist dafür nicht nötig.

- **`KEYS_DIR` teilen:** Jede Änderung an `keys.json` (erster Schlüssel, Aufräumen, `keys rotate`) läuft unter der Sperrdatei `keys.json.lock`. Instanzen, die gleichzeitig auf einem leeren Verzeichnis starten, bekommen so denselben Schlüssel. Eine Sperre eines abgestürzten Prozesses wird nach 30 Sekunden entfernt. Das Verzeichnis muss für alle Instanzen beschreibbar sein.
- **Nach `keys rotate`** jede Instanz neu starten.
- **Outbox:** Jede Instanz arbeitet sie ab. Die Zeilen werden dabei gesperrt (`FOR UPDATE SKIP LOCKED`), jeder Back-Channel-Logout geht also nur einmal hinaus.
- **Rate-Limits** zählen im Arbeitsspeicher jeder Instanz. Das wirksame Limit liegt deshalb bis zum Faktor der Instanzanzahl höher.

## Datenbank im eigenen Code

Im eigenen Code liefert `createDatabase(url)` die Datenbankverbindung, die auch `migrate` und die Verwaltungsfunktionen in `admin` nehmen. `createPool` ist ein veralteter Alias dafür.

## Optionen

Das [Konfigurationshandbuch](../../docs/configuration.md#2-lizenzserver) beschreibt jede Einstellung ausführlicher, mit den Werten, die zum Kunden-Server passen müssen, und Beispielkonfigurationen.

`start` liest außerdem `PORT` (Standard 3000) und `SEED_FILE` (Seed-Datei, die beim Start in eine leere Datenbank eingespielt wird).

| Option | Umgebung (`start`) | Standard | Bedeutung |
| --- | --- | --- | --- |
| `issuer` | `ISSUER` | Pflicht | Öffentliche Issuer-Adresse (https) |
| `databaseUrl` | `DATABASE_URL` | Pflicht | `mariadb://…`, `mysql://…`, `postgres://…` oder `sqlite:…` (siehe [Datenbanken](#datenbanken)) |
| `keysDir` | `KEYS_DIR` | Pflicht | Satz der Signaturschlüssel (`keys.json`), wird beim ersten Start angelegt. Mehrere Instanzen dürfen es teilen (siehe [Mehrere Instanzen](#mehrere-instanzen)) |
| `redisUrl` | `REDIS_URL` | keiner | Sitzungsereignisse auf Redis veröffentlichen |
| `metricsToken` | `METRICS_TOKEN` | keiner | Bearer-Token für `/metrics`, mindestens 32 Zeichen. Ohne Token ist `/metrics` aus |
| `allowInsecureLocalhost` | `ALLOW_INSECURE_LOCALHOST` | `false` | Nur für die Entwicklung: `http://` auf `*.localhost` erlauben. Schreibt eine Warnung ins Log |
| `rateLimits` | | Account 10/min, IP 30/min, Server 600/min | Rate-Limits für Anmeldungen |
| `offlineAlerts` | | lang > 1 h; 3 Ausfälle in 24 h | Wann gemeldete Offline-Phasen einen Alarm auslösen |
| `onAlert`, `log` | | `log` / Konsole | Hooks für Alarme und Log. Ohne `onAlert` landen Alarme als `ALERT {…}` im Log |

### Timer

| Option | Umgebung | Standard | Was sie steuert |
| --- | --- | --- | --- |
| `accessTokenTtlSeconds` | `ACCESS_TOKEN_TTL_S` | 300 (5 min) | Lebensdauer des Access-Tokens. Begrenzt, wie lange ein widerrufenes Token dort funktioniert, wo die Sperrliste nicht verfügbar ist |
| `idTokenTtlSeconds` | | 300 | Lebensdauer des ID-Tokens |
| `refreshTokenTtlSeconds` | `REFRESH_TOKEN_TTL_S` | 1209600 (14 Tage) | Lebensdauer des Refresh-Tokens (wird bei jeder Erneuerung ausgetauscht) |
| `defaultLeaseGraceSeconds` | `LEASE_GRACE_PERIOD_S` | 259200 (72 h) | Lebensdauer der Lease für Lizenzen, die ohne `leaseGracePeriodSeconds` angelegt wurden: wie lange ein Kunden-Server offline arbeiten darf |
| `keyRotationOverlapSeconds` | `KEY_ROTATION_OVERLAP_S` | 86400 | Wie lange ein ausgemusterter Signaturschlüssel in der JWKS bleibt |
| `outboxPollIntervalMs` | `OUTBOX_POLL_INTERVAL_MS` | 500 | Abfrageintervall der Outbox (Commits wecken den Worker außerdem sofort) |
| `backchannel.baseMs` / `maxMs` | | 1000 / 300000 | Wartezeiten zwischen Wiederholungen des Back-Channel-Logouts |
| `backchannel.alertAfterAttempts` / `maxAttempts` | | 5 / 30 | Erst Alarm, dann Aufgeben |
| `backchannel.timeoutMs` | | 5000 | Timeout einer Back-Channel-Anfrage |
| `clockDriftAlertMs` | `CLOCK_DRIFT_ALERT_MS` | 30000 | Alarm, wenn `X-Server-Time` eines Kunden-Servers stärker abweicht |
| `cleanupIntervalSeconds` | | 300 | Entfernen abgelaufener OIDC-Einträge |

Die Kulanzzeit der Lease lässt sich auch pro Kunde mit `license grace` setzen.

## Entwicklung

```sh
npm test   # ohne TEST_DATABASE_URL auf SQLite; Redis-Tests brauchen TEST_REDIS_URL, sonst werden sie übersprungen
```

Ohne `TEST_DATABASE_URL` läuft die ganze Testsuite auf einer SQLite-Datei im temporären Verzeichnis, ohne Docker. Gegen einen Datenbankserver muss der Benutzer Datenbanken anlegen dürfen, denn jede Testdatei verwendet ihre eigene. Die Tests mit zwei Instanzen auf einer Datenbank (`test/multi-instance.test.js`) laufen nur gegen einen Datenbankserver. Zum Beispiel:

```sh
docker run -d --name auth-test-mariadb -e MARIADB_ROOT_PASSWORD=test -p 127.0.0.1:33306:3306 mariadb:11.4
TEST_DATABASE_URL=mariadb://root:test@127.0.0.1:33306/license_test npm test

docker run -d --name auth-test-mysql -e MYSQL_ROOT_PASSWORD=test -p 127.0.0.1:33307:3306 mysql:8.4
TEST_DATABASE_URL='mysql://root:test@127.0.0.1:33307/license_test?allowPublicKeyRetrieval=true' npm test

docker run -d --name auth-test-postgres -e POSTGRES_PASSWORD=test -p 127.0.0.1:35432:5432 postgres:17
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:35432/postgres npm test
```

Die Container brauchen nach dem Start einige Sekunden, bis sie Verbindungen annehmen.

### Neue Migrationen

Migrationen stehen in `src/db/migrations.js` und werden nie nachträglich geändert. Jede neue Migration bekommt Statements für `mariadb`, `postgres` und `sqlite` (`mysql` fällt auf `mariadb` zurück, wenn es nicht angegeben ist). Ein Unit-Test schlägt fehl, wenn ein Dialekt fehlt oder die Tabellen und Spalten der Dialekte voneinander abweichen. Konventionen:

| MariaDB/MySQL | PostgreSQL | SQLite |
| --- | --- | --- |
| `DATETIME(3)`, Standard `CURRENT_TIMESTAMP(3)` | `TIMESTAMPTZ(3)`, Standard `now()` | `TEXT`, Standard `(strftime('%Y-%m-%d %H:%M:%f', 'now'))` |
| `JSON` | `JSONB` | `TEXT` |
| `BOOLEAN` | `BOOLEAN` | `INTEGER` |
| `ENUM('a','b')` | `VARCHAR(n) CHECK (x IN ('a','b'))` | `TEXT CHECK (x IN ('a','b'))` |
| `BIGINT AUTO_INCREMENT` | `BIGINT GENERATED BY DEFAULT AS IDENTITY` | `INTEGER PRIMARY KEY AUTOINCREMENT` |
| `KEY name (…)` in `CREATE TABLE` | eigenes `CREATE INDEX name ON …` | eigenes `CREATE INDEX name ON …` |

Eine neue Spalte mit Zeitstempel, JSON oder Boolean kommt außerdem in die passende Liste in `src/db/columns.js`. Ein Statement darf auch eine Funktion `(q) => Promise<void>` sein, wenn ein Dialekt etwas nicht in SQL kann. Ein Beispiel ist Migration 2, die Client-Secrets auf PostgreSQL und SQLite in JavaScript hasht. Datenbankspezifisches SQL außerhalb der Migrationen gehört in die Helfer von `src/db/sql.js` (`upsert`, `insertIgnore`, `forUpdate`, `deleteLimited`).

`oidc-provider` ist auf eine exakte Version festgelegt. Der Wrapper für den Refresh-Grant verwendet zwei interne Module davon (`lib/helpers/grants.js` und `lib/actions/grants/refresh_token.js`). Vor einem Update müssen diese geprüft werden. Dasselbe gilt für das Überschreiben von `Client.prototype.compareClientSecret`, das die gehashten Client-Secrets prüft.

Dieses Paket steht für sich allein: Es darf nichts aus den Nachbarpaketen importieren.
