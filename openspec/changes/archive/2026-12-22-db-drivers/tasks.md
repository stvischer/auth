# Tasks

## 1. Treiberschicht und MariaDB-Treiber (Design D1–D3, D7)

- [x] 1.1 `src/db/params.js` mit der Array-Expansion (`IN (?)`) und der Übersetzung von `?` in `$n` schreiben. Der Tokenizer überspringt Literale, Bezeichner in doppelten Anführungszeichen und Kommentare, und ein leeres Array ist ein Fehler. Unit-Tests für alle Fälle in `test/unit.test.js` ergänzen und mit `npm test -w packages/license-server` ohne Datenbank prüfen
- [x] 1.2 `src/db/columns.js` mit `TIMESTAMP_COLUMNS`, `JSON_COLUMNS` und `BOOLEAN_COLUMNS` sowie einer `normalizeRow` anlegen (Ganzzahlen liefern die Treiber selbst als `number`, siehe Design D3). Einen Unit-Test ergänzen, der die Listen gegen das MariaDB-DDL in `migrations.js` abgleicht und bei einer fehlenden Spalte fehlschlägt
- [x] 1.3 `src/db/drivers/mariadb.js` aus dem heutigen `createPool` herauslösen und die Treiber-Schnittstelle aus Design D1 umsetzen: `query`, `transaction` mit Retry bei Deadlock, die `sql`-Hilfen, `migrationLock` über `GET_LOCK`, `ping`, `serverVersion` und `close`. Den Dialekt erkennt der Treiber an `VERSION()` (MariaDB/MySQL). Prüfen, dass die bestehende Testsuite gegen MariaDB 11.4 unverändert besteht
- [x] 1.4 `src/db/index.js` auf `createDatabase(url)` mit Auswahl nach Schema umbauen, mit einer Meldung, die bei unbekanntem Schema die unterstützten Schemata nennt. `createPool` bleibt als `@deprecated`-Alias, `transaction(db, fn)` delegiert an den Treiber, und die Versionsprüfung mit Mindestversion pro Dialekt läuft vor `migrate`. Unit-Tests für die Auswahl, die Meldung bei unbekanntem Schema und die Meldung bei zu alter Version ergänzen
- [x] 1.5 `createDatabase` und die Treiber-Typen aus `src/index.js` exportieren, die Typen mit `npm run build:types -w packages/license-server` neu erzeugen und mit `npm run typecheck` prüfen

## 2. Portables SQL im Lizenzserver (Design D3, D4)

- [x] 2.1 Die Upserts in `repository.js` (Kunde, Lizenz, Client, Link) und `oidc/adapter.js` auf `sql.upsert` und `insertOfflineEvent` auf `sql.insertIgnore` umstellen. `updated_at` setzt das Repository bei jedem Update selbst. Prüfen, dass `cli.test.js` und `oidc-provider.test.js` gegen MariaDB bestehen
- [x] 2.2 `touchServer` auf Insert-or-ignore mit anschließendem bedingtem `UPDATE` umstellen (Design D4). Einen Test für gleichzeitige erste Kontakte derselben UUID und für einen gesperrten oder fremden Server ergänzen und gegen MariaDB prüfen
- [x] 2.3 `FOR UPDATE` in `repository.js`, `sessions.js` und `outbox.js` über `sql.forUpdate({ skipLocked })` erzeugen. `CURRENT_TIMESTAMP(3)` in `outbox.js` und `oidc/adapter.js` durch einen `now`-Parameter ersetzen, `deleteExpired` auf `sql.deleteExpiredBatch` umstellen und die Adapterklasse umbenennen. Prüfen, dass `license-and-sessions.test.js` und `sync-and-backchannel.test.js` gegen MariaDB bestehen
- [x] 2.4 Mit `grep -rn "\.query(" packages/license-server/src` prüfen, dass außerhalb von `src/db/` kein dialektspezifisches SQL mehr steht (`ON DUPLICATE`, `INSERT IGNORE`, `GET_LOCK`, `IF(`, `LIMIT` in `DELETE`, `CURRENT_TIMESTAMP`)

## 3. Migrationen pro Dialekt (Design D6)

- [x] 3.1 `migrations.js` auf `statements` pro Dialekt umstellen, wobei Funktionen als Statements erlaubt sind und `mysql` auf `mariadb` zurückfällt. Das bestehende MariaDB-DDL unverändert übernehmen. Prüfen, dass eine bestehende MariaDB-Testdatenbank mit beiden Migrationen keine neue Migration bekommt
- [x] 3.2 Das DDL für PostgreSQL und SQLite zu Migration 1 schreiben (`CHECK` statt `ENUM`, `jsonb`/`TEXT`, `timestamptz(3)`/`TEXT`, Identity bzw. `AUTOINCREMENT`, dieselben Indizes und Fremdschlüssel). Migration 2 für beide als Funktion mit `hashClientSecret` umsetzen
- [x] 3.3 Einen Unit-Test ohne Datenbank ergänzen, der fehlschlägt, wenn eine Migration für einen Dialekt fehlt oder Versionen und Namen abweichen

## 4. SQLite-Treiber (Design D5, D7)

- [x] 4.1 `src/db/drivers/sqlite.js` mit `node:sqlite` umsetzen: die URL-Formen `sqlite:/abs`, `sqlite:rel` und `sqlite::memory:`, WAL-Modus, `busy_timeout`, `foreign_keys`, eine Warteschlange, die alle Zugriffe serialisiert, `BEGIN IMMEDIATE`, `forUpdate` als leeren String, `migrationLock` über `BEGIN EXCLUSIVE` und die Zeitstempel als UTC-Text
- [x] 4.2 `test/helpers.js` so ändern, dass ohne `TEST_DATABASE_URL` eine SQLite-Datei pro Testdatei im temporären Verzeichnis entsteht, und `skipWithoutDb` für die Lizenzserver-Tests entfernen. Prüfen, dass `npm test -w packages/license-server` ohne Umgebungsvariablen alle Tests ausführt und besteht
- [x] 4.3 Einen Konformitätstest `test/db-drivers.test.js` für die Treiberschicht schreiben: Upsert, Insert-or-ignore, Arrays, Zeit-Roundtrip mit `TZ=Europe/Berlin`, `affectedRows` und gleichzeitige Transaktionen. Dazu kommt das Spec-Szenario „Gleichzeitige Anmeldungen auf SQLite“, bei dem genau eine Sitzung aktiv bleibt. Gegen SQLite prüfen

## 5. PostgreSQL-Treiber (Design D2, D5, D7)

- [x] 5.1 `pg@^8` als optionale `peerDependency` mit `peerDependenciesMeta` und als devDependency in `packages/license-server/package.json` eintragen und prüfen, dass `npm ls -w packages/license-server pg` es auflöst
- [x] 5.2 `src/db/drivers/postgres.js` umsetzen: `pg` per dynamischem `import()` laden, mit einer Meldung, die bei fehlendem Paket `pg` nennt. Dazu kommen `TimeZone=UTC`, `$n`-Platzhalter, `int8` als `number`, Retry bei `40001`/`40P01`, `pg_advisory_lock` und Migrationen in einer Transaktion. Prüfen, dass die ganze Testsuite mit `TEST_DATABASE_URL=postgres://…` gegen `postgres:17` besteht
- [x] 5.3 Einen Test ergänzen, der das Paket ohne `pg` importiert und mit einer MariaDB- oder SQLite-URL startet. Ein zweiter Test prüft, dass mit `postgres://` ohne `pg` die Meldung erscheint, die das Paket nennt. Den Installationstest um den Import ohne `pg` erweitern und mit `npm run test:install` prüfen

## 6. MySQL 8.4 (Design D4, D7)

- [x] 6.1 Den Dialekt `mysql` im MariaDB-Treiber ergänzen: das Upsert mit Zeilenalias (`AS new`) und die Anpassungen, die die Testsuite gegen `mysql:8.4` zeigt. Prüfen, dass die ganze Testsuite mit `TEST_DATABASE_URL=mysql://…` gegen MySQL 8.4 besteht und das Serverlog keine Warnungen über veraltete Syntax enthält
- [x] 6.2 Einen Test für das Spec-Szenario „MariaDB hinter einer mysql-URL“ ergänzen und gegen MariaDB 11.4 prüfen

## 7. Mehrere Instanzen (Spec: Atomic session replacement, Zwei Outbox-Worker)

- [x] 7.1 Einen Test mit zwei Lizenzserver-Instanzen auf derselben Datenbank schreiben. Er deckt gleichzeitige Anmeldungen für dasselbe Konto (genau eine aktive Sitzung), einen Widerruf mit genau einer Back-Channel-Zustellung und zwei gleichzeitige Starts auf leerer Datenbank (jede Migration genau einmal) ab. Er wird für SQLite übersprungen. Gegen MariaDB, MySQL und PostgreSQL prüfen

## 8. CI und Dokumentation

- [x] 8.1 `.github/workflows/ci.yml` und `release.yml` um eine Matrix aus `mariadb:11.4`, `mysql:8.4`, `postgres:17` und SQLite ohne Service-Container erweitern. Die E2E-Jobs bleiben bei MariaDB. Mit einem CI-Lauf auf dem Branch prüfen, dass alle vier Jobs grün sind
- [x] 8.2 Im README des Pakets und im Projekt-README die unterstützten Datenbanken mit Mindestversionen, die URL-Formen, `npm install pg`, die Grenze von SQLite auf eine Instanz, die Testbefehle pro Datenbank und die DDL-Konventionen für neue Migrationen beschreiben. Dazu kommen die Beschreibung von `databaseUrl` in `config.js` und die Hilfe in `cli.js`. Prüfen, dass die dokumentierten `docker run`- und `npm test`-Befehle wie geschrieben funktionieren
- [x] 8.3 Im CHANGELOG des Pakets die neuen Datenbanken, `createDatabase`, den veralteten Alias `createPool` und den BREAKING-Hinweis für die Typen eintragen

## Workflow follow-up

- Mit `multi-site-customers` abstimmen: Wer zuletzt umsetzt, schreibt dessen Migration für alle Dialekte (Design, Migration Plan, Schritt 5).
- Die Change archivieren, sobald die Review-Anforderungen des Projekts erfüllt sind, und die synchronisierten Specs prüfen.
