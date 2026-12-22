# Proposal

## Why

Der Lizenzserver läuft nur auf MariaDB. Das README verlangt „MariaDB 11.4 oder neuer“, und der Code hängt an vielen Stellen an MariaDB-Eigenheiten: `ON DUPLICATE KEY UPDATE … VALUES()`, `INSERT IGNORE`, `GET_LOCK`, `ENUM`-Spalten, die Expansion von Arrays in `IN (?)`, `DELETE … LIMIT`, `affectedRows` mit der MySQL-Bedeutung 1/2/0 und die MariaDB-Typumwandlung im Connector. Daraus ergeben sich drei Probleme:

- **Betreiber mit anderer Datenbank.** Wer PostgreSQL oder MySQL 8 schon betreibt, sichert und überwacht, muss für den Lizenzserver eine zusätzliche MariaDB aufsetzen. Das ist für den Pilot die häufigste Rückfrage.
- **`mysql://` ist irreführend.** `createPool` akzeptiert `mysql://`, behandelt die Datenbank aber als MariaDB. Gegen ein echtes MySQL 8 ist das nie getestet, und `VALUES()` in `ON DUPLICATE KEY UPDATE` ist dort veraltet.
- **Keine Datenbanktests ohne Docker.** Ohne `TEST_DATABASE_URL` werden alle Tests des Lizenzservers mit Datenbank übersprungen. Für kleine Installationen und für Entwicklung fehlt eine eingebaute Datenbank, obwohl der Kunden-Server `node:sqlite` schon nutzt.

Der richtige Zeitpunkt ist jetzt, solange die Schemaversionen noch wenige sind und `multi-site-customers` die nächste Migration erst vorbereitet.

## What Changes

- **Eine Datenbankschicht mit Treibern im Lizenzserver.** Repository, Sitzungstransaktion, Outbox, Journal-Abgleich und der OIDC-Adapter sprechen nur noch mit einer kleinen Treiber-Schnittstelle (Abfrage, Transaktion, Zeilensperre, Upsert, Insert-or-ignore, Migrationssperre, Aufräumen abgelaufener Zeilen). Der Treiber gibt Zeilen einheitlich zurück: Zeitstempel als `Date` in UTC, JSON-Spalten als Objekte, Booleans als `boolean`, Zähler als `number`, Schreibergebnisse als `{ affectedRows }`.
- **Vier Datenbanken**, gewählt über das Schema von `DATABASE_URL`:
  - `mariadb://`: MariaDB 11.4 oder neuer, wie bisher.
  - `mysql://`: MySQL 8.4 oder neuer, über denselben Connector. Ob MariaDB oder MySQL antwortet, erkennt der Treiber an der Serverversion. Eine MariaDB hinter `mysql://` funktioniert also weiter.
  - `postgres://` / `postgresql://`: PostgreSQL 15 oder neuer, mit `pg` als optionaler Peer-Dependency, die nur bei diesem Schema geladen wird.
  - `sqlite:`: SQLite über das eingebaute `node:sqlite`, für **eine** Instanz des Lizenzservers (Entwicklung, Tests, kleine Installationen). Mehrere Instanzen auf einer SQLite-Datei werden nicht unterstützt.
- **Migrationen pro Dialekt.** Jede Migration hat dieselbe Versionsnummer und denselben Namen in allen Dialekten, mit eigenem DDL pro Dialekt. Ein Test stellt sicher, dass keine Migration einen Dialekt auslässt. Bestehende MariaDB-Datenbanken bleiben unverändert und brauchen keine Migration.
- **Gleiches Verhalten unter jedem Treiber.** „Last login wins“, die atomare Ablösung von Sitzungen, die Outbox (inklusive paralleler Worker, wo die Datenbank `SKIP LOCKED` kann), Account-Sync-Versionen und der Journal-Abgleich verhalten sich auf jeder Datenbank gleich.
- **Die ganze Testsuite des Lizenzservers läuft gegen jeden Treiber.** `TEST_DATABASE_URL` wählt den Treiber. Ohne die Variable laufen die Tests auf SQLite statt übersprungen zu werden. CI bekommt eine Matrix aus MariaDB, MySQL, PostgreSQL und SQLite.
- **Öffentliche API.** Neu ist `createDatabase(url)`, das asynchron einen Treiber liefert. `createPool` bleibt als veralteter Alias. **BREAKING:** `createPool` liefert jetzt ein Promise, und der Rückgabewert ist kein `mariadb.Pool` mehr, sondern die Treiber-Schnittstelle. Wer `createPool(url).query(…)` aufruft oder Methoden des MariaDB-Pools direkt nutzt, muss auf `await createDatabase(url)` umstellen.
- **Dokumentation.** README des Pakets und des Projekts nennen die unterstützten Datenbanken, die URL-Formen und die Grenze von SQLite. Die Sandbox bleibt bei MariaDB.

## Capabilities

### New Capabilities
- `license-server-storage`: auf welchen Datenbanken der Lizenzserver läuft und wie er sie auswählt. Dazu gehören die URL-Schemata, die Mindestversionen, die Erkennung von MariaDB und MySQL, Migrationen für jeden Dialekt, die Grenze von SQLite auf eine Instanz, die optionale Abhängigkeit `pg` und gleiches Verhalten unter jedem Treiber, auch bei gleichzeitigen Anmeldungen.

### Modified Capabilities
- `single-session-enforcement`: Die Anforderung „Atomic session replacement“ gilt ausdrücklich unter jeder unterstützten Datenbank und für mehrere Instanzen des Lizenzservers, soweit der Treiber mehrere Instanzen zulässt.

## Impact

- **license-server:**
  - `src/db/` wird zu einer Treiberschicht: `index.js` (Auswahl nach URL, `createDatabase`, `transaction`, `migrate`), `drivers/{mariadb,postgres,sqlite}.js` (MySQL ist eine Variante von `mariadb.js`) und `migrations.js` mit DDL pro Dialekt.
  - `repository.js`, `sessions.js`, `outbox.js`, `sync.js`, `oidc/adapter.js` (Klasse umbenannt, Upsert und Aufräumen über den Treiber) und `server.js` (Healthcheck).
  - `touchServer` erkennt neue Server ohne die MySQL-Semantik von `affectedRows`.
  - `package.json`: `pg` als optionale Peer-Dependency und als devDependency. `mariadb` bleibt eine Dependency.
  - Typdeklarationen für `createDatabase` und die Treiber-Schnittstelle. CLI und Konfiguration nennen die neuen URL-Formen.
- **Tests:** `test/helpers.js` legt eine frische Datenbank pro Testdatei für jeden Dialekt an. Dazu kommen Konformitätstests für die Treiberschicht und ein Test, der die Vollständigkeit der Migrationen prüft.
- **CI:** Die Workflows `ci.yml` und `release.yml` bekommen eine Datenbankmatrix.
- **Laufende Changes:** `multi-site-customers` fügt eine Migration hinzu. Welche der beiden Changes zuletzt umgesetzt wird, schreibt die Migration für alle Dialekte.
- **Unverändert:** das Protokoll auf der Leitung (`docs/protocol.md`), der Kunden-Server, der Client und die Sandbox.
