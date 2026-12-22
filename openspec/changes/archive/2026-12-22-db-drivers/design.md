# Design

## Context

Der Datenzugriff des Lizenzservers liegt in `src/db/index.js` (Pool, `transaction`, `migrate`), `src/db/migrations.js` (zwei Migrationen, reines MariaDB-DDL) und `src/repository.js`. SQL steht aber auch in `sessions.js` (`FOR UPDATE`), `outbox.js` (`FOR UPDATE SKIP LOCKED`, `IN (?)` mit Array), `oidc/adapter.js` (`ON DUPLICATE KEY UPDATE`, `DELETE … LIMIT`) und `server.js` (Healthcheck). Jede Funktion nimmt ein `Queryable` (Pool oder Verbindung), damit der Aufrufer den Transaktionsumfang bestimmt. Dieses Muster bleibt.

MariaDB-Eigenheiten, auf die sich der Code verlässt:

| Stelle | MariaDB | Problem auf anderen Datenbanken |
|---|---|---|
| Upserts (Kunde, Lizenz, Client, Link, OIDC-Payload) | `ON DUPLICATE KEY UPDATE x = VALUES(x)` | MySQL 8.4: `VALUES()` veraltet. PG/SQLite: `ON CONFLICT` |
| `insertOfflineEvent` | `INSERT IGNORE` | PG/SQLite: `ON CONFLICT DO NOTHING` |
| `touchServer` | `affectedRows` 1/2/0, `IF()` im Update | anderswo andere Bedeutung von `affectedRows` |
| `migrate` | `GET_LOCK` | PG: Advisory Lock, SQLite: Dateisperre |
| Outbox-Claim | `IN (?)` mit Array, `SKIP LOCKED` | PG: keine Array-Expansion. SQLite: keine Zeilensperren |
| `deleteExpired` | `DELETE … LIMIT` | PG hat kein `DELETE … LIMIT` |
| Schema | `ENUM`, `JSON`, `DATETIME(3)`, `AUTO_INCREMENT`, `ENGINE=InnoDB` | anders oder fehlend |
| Migration 2 | `SHA2()`, `CONCAT()` | SQLite hat kein SHA-256 |
| Zeilen lesen | `typeCast`, `autoJsonMap`, `bigIntAsNumber` | PG liefert `int8` als String, SQLite JSON als Text und Zeit als Text |

Die Schnittstelle von `index.js` (`createPool`, `migrate`, `transaction`) ist öffentlich.

## Goals / Non-Goals

**Goals:**
- Eine Treiber-Schnittstelle, gegen die der restliche Code ohne Dialektwissen schreibt, abgesehen von wenigen benannten Hilfen.
- Keine Datenmigration für bestehende MariaDB-Installationen, und das bisherige SQL auf MariaDB bleibt möglichst gleich.
- Eine Testsuite für alle Treiber, die ohne Docker auf SQLite läuft.

**Non-Goals:**
- Kein ORM und kein Query-Builder als neue Laufzeitabhängigkeit.
- Keine Migration bestehender Daten von einer Datenbank in eine andere. Ein Export- oder Import-Werkzeug ist eine eigene Change.
- Kein SQLite-Betrieb mit mehreren Prozessen oder mehreren Instanzen.
- Die Sandbox bleibt bei MariaDB. Ein Compose-Profil für PostgreSQL kann später kommen.
- Der Kunden-Server ist nicht betroffen. Sein `node:sqlite`-Speicher und Redis bleiben, wie sie sind.

## Decisions

### D1. Eigene dünne Treiberschicht statt Query-Builder

Ein Treiber ist ein Objekt mit:

```
dialect: 'mariadb' | 'mysql' | 'postgres' | 'sqlite'
query(sql, params?) → rows[] | { affectedRows, insertId? }
transaction(fn: (tx) => Promise<T>) → Promise<T>     // tx hat query() und die Hilfen unten
sql: { upsert(table, cols, keyCols, updateCols), insertIgnore(table, cols), forUpdate({ skipLocked }), deleteExpiredBatch(table, limit) }
migrationLock(fn), ping(), serverVersion(), close()
```

`transaction(pool, fn)` aus `db/index.js` bleibt als Funktion und ruft `driver.transaction(fn)` auf. So ändert sich keine Aufrufstelle. Repository-Funktionen nehmen weiter ein `Queryable`, das jetzt Treiber oder Transaktion ist.

*Alternativen:* Kysely oder Knex würden die Dialekte abdecken, bringen aber eine neue Laufzeitabhängigkeit und einen Umbau aller rund 60 Abfragen mit sich. Das SQL ist hier klein und überschaubar, und die meisten Abfragen sind schon portables Standard-SQL. Die wenigen Abweichungen über benannte Hilfen abzudecken, ist billiger und bleibt lesbar.

### D2. Platzhalter und Arrays

Der Code schreibt weiter `?`. Die Schicht vor dem Treiber expandiert Array-Parameter (`IN (?)` mit `[a, b]` → `IN (?, ?)`), und zwar für alle Dialekte gleich, statt sich auf den MariaDB-Connector zu verlassen. Der PostgreSQL-Treiber übersetzt `?` danach in `$1…$n`. Der Tokenizer überspringt dabei Zeichenketten in einfachen Anführungszeichen, Bezeichner in doppelten Anführungszeichen und Kommentare. Das SQL stammt ausschließlich aus dem eigenen Code, deshalb reicht ein kleiner Tokenizer. Ein leeres Array ist ein Fehler, keine leere Liste: Aufrufer prüfen das bereits (`revokeGrants`).

### D3. Einheitliche Zeilen

Jeder Treiber normalisiert gelesene Zeilen anhand einer Spaltenliste im Schemamodul (`TIMESTAMP_COLUMNS`, `JSON_COLUMNS`, `BOOLEAN_COLUMNS`, nach Spaltenname). Ganzzahlen brauchen keine Liste: Der MariaDB-Connector liefert sie mit `bigIntAsNumber` als `number`, der PostgreSQL-Treiber setzt einen eigenen Parser für `int8` (auch `COUNT(*)`), und `node:sqlite` liefert ohnehin `number`. Die Normalisierung geschieht nicht anhand von Typinformationen des Treibers, denn `node:sqlite` liefert keine verlässlichen Spaltentypen, und Aliase wie `COUNT(*) AS n` haben ohnehin keine. Die Liste ist eine einzige Quelle. Ein Test prüft, dass jede `DATETIME`/`JSON`/`BOOLEAN`-Spalte im MariaDB-Schema darin vorkommt.

- **Zeit:** Gespeichert wird UTC mit Millisekunden. MariaDB/MySQL: `DATETIME(3)` mit Sitzungszeitzone `+00:00`, wie bisher. PostgreSQL: `timestamptz(3)`, Sitzung mit `TimeZone=UTC`. SQLite: `TEXT` im Format `YYYY-MM-DD HH:MM:SS.mmm`. Dieses Format lässt sich lexikografisch vergleichen und entspricht `strftime('%Y-%m-%d %H:%M:%f','now')`.
- **Jetzt in SQL:** `CURRENT_TIMESTAMP(3)` steht heute direkt im SQL (Outbox, OIDC-Adapter). Diese Stellen bekommen stattdessen `now` als Parameter aus JavaScript. Das ist portabel und macht die Uhr in Tests steuerbar. Defaults im DDL schreibt jeder Dialekt selbst.
- **Schreibergebnis:** `{ affectedRows }` bedeutet überall „Zeilen, die die Bedingung erfüllt haben“, auch wenn sich ihre Werte nicht geändert haben. Das ist der Standard des MariaDB-Connectors (`foundRows: true`), `rowCount` bei PostgreSQL und `changes` bei SQLite. Aufrufer wie `setLicenseStatus` verlassen sich darauf, um „unbekannter Kunde“ zu erkennen. Upsert-Zähler werden nirgends ausgewertet (siehe D4).

### D4. Upserts und `touchServer`

`sql.upsert` erzeugt:
- MariaDB: `ON DUPLICATE KEY UPDATE c = VALUES(c)`, wie bisher.
- MySQL 8.4: `INSERT … AS new ON DUPLICATE KEY UPDATE c = new.c`.
- PostgreSQL/SQLite: `ON CONFLICT (keys) DO UPDATE SET c = excluded.c`.

`touchServer` verlässt sich heute auf `affectedRows === 1` und `IF()`. Neu läuft es in zwei Schritten: erst `insertIgnore`, wobei `affectedRows === 1` für einen neuen Server steht, dann `UPDATE customer_servers SET last_contact_at = ?, last_drift_ms = ? WHERE id = ? AND customer_id = ? AND NOT blocked`. Das ist auf allen Dialekten gleich und hat genau die bisherige Semantik. Zwei gleichzeitige erste Kontakte ergeben genau einen Insert.

*Alternative:* `RETURNING (xmax = 0)` auf PostgreSQL wäre nur ein Statement, aber dafür ein Sonderweg pro Dialekt.

### D5. Sperren und Transaktionen

- **MariaDB, MySQL, PostgreSQL:** `REPEATABLE READ` bei MariaDB/MySQL (Standard) bzw. `READ COMMITTED` bei PostgreSQL (Standard), dazu explizite Zeilensperren über `sql.forUpdate()`. Die bestehende Sperrreihenfolge (Konto, dann Lizenz) bleibt. Deadlocks und Serialisierungsfehler (`40001`, `40P01`, MySQL `1213`) wiederholt `transaction` bis zu dreimal. Auf MariaDB ist das neu, aber harmlos.
- **SQLite:** `forUpdate()` liefert einen leeren String. `transaction` beginnt mit `BEGIN IMMEDIATE` und hält die eine Verbindung. Weil `node:sqlite` synchron auf einer Verbindung arbeitet, laufen asynchrone Transaktionen sonst ineinander. Deshalb serialisiert der Treiber **alle** Zugriffe über eine Warteschlange: Eine offene Transaktion hält sie bis zum Commit, und Abfragen außerhalb einer Transaktion warten so lange. Das macht „Atomic session replacement“ in einer Instanz trivial korrekt. Der Preis ist kein Parallelismus, was für den Einsatzzweck reicht. WAL-Modus, `busy_timeout = 5000` und `foreign_keys = ON` werden beim Öffnen gesetzt.
- **Outbox:** `SKIP LOCKED` auf MariaDB/MySQL/PostgreSQL. Auf SQLite entfällt es, weil es nur eine Instanz gibt.

### D6. Migrationen pro Dialekt

Eine Migration bleibt `{ version, name }` und bekommt `statements` pro Dialekt: `{ mariadb: [...], mysql?: [...], postgres: [...], sqlite: [...] }`. Fehlt `mysql`, gilt `mariadb`. Ein Statement darf auch eine Funktion `(tx) => Promise<void>` sein. Migration 2 (Client-Secrets hashen) ist auf PostgreSQL und SQLite eine Funktion, die die Hashes in JavaScript mit `hashClientSecret` berechnet. Auf einer frischen Datenbank ändert sie ohnehin keine Zeile.

- **Typen:** `ENUM` wird auf PostgreSQL/SQLite zu `VARCHAR`/`TEXT` mit `CHECK`. `JSON` wird zu `jsonb` bzw. `TEXT`. `AUTO_INCREMENT` wird zu `bigint GENERATED BY DEFAULT AS IDENTITY` bzw. `INTEGER PRIMARY KEY AUTOINCREMENT`. `ON UPDATE CURRENT_TIMESTAMP(3)` (bei `licenses.updated_at` und `accounts.updated_at`) gibt es nur auf MariaDB/MySQL. Auf den anderen Dialekten setzt das Repository die Spalte bei jedem Update selbst. Das tut es künftig für alle Dialekte, damit das Verhalten gleich bleibt.
- **Sperre:** MariaDB/MySQL weiter `GET_LOCK`. PostgreSQL nutzt `pg_advisory_lock` mit einer festen Schlüsselzahl, und die Migration läuft dort in einer Transaktion, weil DDL auf PostgreSQL transaktional ist. SQLite nutzt `BEGIN EXCLUSIVE`.
- **Vollständigkeit:** Ein Unit-Test schlägt fehl, wenn eine Migration für einen Dialekt fehlt. Der Test läuft ohne Datenbank.
- **Versionsprüfung** vor der Migration, mit `SELECT VERSION()` bzw. `SHOW server_version_num` bzw. `sqlite_version()`. SQLite verlangt 3.35 oder neuer, wegen `RETURNING` und `DROP COLUMN` für spätere Migrationen. Das in Node 22.5 eingebaute SQLite ist neuer.

### D7. Auswahl und Abhängigkeiten

`createDatabase(url, options)` wählt nach Schema:
- `mariadb:`/`mysql:` → `drivers/mariadb.js` mit dem bestehenden `mariadb`-Connector. Er unterstützt `caching_sha2_password` von MySQL 8. Nach dem Verbinden entscheidet `VERSION()` (enthält `MariaDB` oder nicht) über `dialect`.
- `postgres:`/`postgresql:` → `drivers/postgres.js` lädt `pg` per dynamischem `import()`. `pg` ist eine optionale `peerDependency` (`^8`). Fehlt es, kommt eine klare Meldung (`npm install pg`).
- `sqlite:` → `drivers/sqlite.js` mit `node:sqlite`. Pfadformen: `sqlite:/abs/pfad.db`, `sqlite:relativ.db` (relativ zum Arbeitsverzeichnis) und `sqlite::memory:` für Tests.

`createPool` bleibt als veralteter Alias von `createDatabase` mit `@deprecated` in den Typen. Weil die Erkennung von MariaDB und MySQL und die Versionsprüfung eine Verbindung brauchen, ist `createDatabase` asynchron, und damit auch der Alias: `createPool` liefert jetzt ein Promise. Der Typ `Pool` wird zur Treiber-Schnittstelle (siehe proposal.md).

*Alternative für MySQL:* `mysql2` als eigener Treiber. Verworfen, weil der `mariadb`-Connector MySQL 8.4 abdeckt und eine weitere Abhängigkeit nichts bringt. Kommt es im Test zu Problemen mit dem Connector, ist `mysql2` der Rückfallweg, ohne dass sich etwas an der Schnittstelle ändert.

### D8. Tests

`test/helpers.js` bekommt pro Dialekt ein `createTestDatabase()`. MariaDB/MySQL: `CREATE DATABASE`. PostgreSQL: `CREATE DATABASE` über die `postgres`-Datenbank. SQLite: eine Datei im temporären Verzeichnis. Ohne `TEST_DATABASE_URL` gilt `sqlite:`, also laufen die DB-Tests immer. `skipWithoutDb` entfällt für die Lizenzserver-Tests. Neue Konformitätstests decken die Treiberschicht direkt ab: Upsert, Insert-or-ignore, Arrays, Zeit-Roundtrip in fremder Zeitzone, gleichzeitige Transaktionen, Retry bei Deadlock und Migrationssperre. CI bekommt eine Matrix aus `mariadb:11.4`, `mysql:8.4`, `postgres:17` und SQLite. Die E2E-Tests laufen weiter nur gegen MariaDB.

## Risks / Trade-offs

- [Neue Migrationen müssen jetzt drei- bis viermal geschrieben werden] → Der Vollständigkeitstest bricht CI, und die DDL-Konventionen pro Dialekt stehen im README des Pakets. `multi-site-customers` ist der erste Fall (siehe Migration Plan).
- [Die Spaltenlisten zur Normalisierung können veralten] → Ein Test gleicht sie mit dem MariaDB-Schema ab (D3).
- [SQLite serialisiert alles und wird unter Last langsam] → Das ist bewusst so. Die Grenze steht in Spec und README, und für mehr Last gibt es PostgreSQL oder MariaDB.
- [Unterschiedliche Isolationsstufen (MariaDB `REPEATABLE READ`, PostgreSQL `READ COMMITTED`)] → Die Korrektheit hängt an expliziten Zeilensperren, nicht an der Isolationsstufe. Die Tests für gleichzeitige Anmeldungen laufen gegen jeden Dialekt, für zwei Instanzen gegen die drei Server-Datenbanken.
- [Der Platzhalter-Tokenizer übersetzt etwas falsch] → Das SQL ist eigenes. Unit-Tests decken Literale, Bezeichner und Kommentare ab, und `?`-Operatoren von `jsonb` werden nicht verwendet.
- [Retry bei Deadlock wiederholt Nebenwirkungen in `fn`] → Transaktionsfunktionen dürfen schon heute nur über `tx` wirken. Ereignisse gehen erst nach dem Commit raus (`onCommitted`). Der Retry umfasst nur `fn` selbst.
- [`mysql://` gegen MariaDB wird zwar weiter erkannt, aber anders als bisher, nämlich über `VERSION()`] → Für diesen Fall gibt es ein eigenes Szenario und einen eigenen Test.

## Migration Plan

1. Für bestehende MariaDB-Installationen ändert sich nichts: gleiche URL, gleiches Schema, keine neue Migration.
2. Neue Installationen auf PostgreSQL/MySQL/SQLite starten mit leerer Datenbank. Die Migrationen legen das Schema an.
3. Wer `createPool` aus TypeScript mit MariaDB-spezifischen Methoden nutzt, stellt auf `createDatabase` und `query`/`transaction` um. Das CHANGELOG nennt das.
4. Rollback: Die vorige Version läuft gegen dieselbe MariaDB-Datenbank weiter, weil sich ihr Schema nicht geändert hat. PostgreSQL-, MySQL- und SQLite-Datenbanken gibt es mit der vorigen Version nicht.
5. Reihenfolge mit `multi-site-customers`: Wird `db-drivers` zuerst umgesetzt, schreibt `multi-site-customers` seine Migration für alle Dialekte. Wird es danach umgesetzt, übersetzt `db-drivers` die dann vorhandene Migration 3 mit.

## Open Questions

- Gibt es für PostgreSQL einen festen Schemanamen (`search_path`) oder immer `public`? Vorerst gilt das Schema aus der URL (`?options=-csearch_path=…`), ohne eigene Option. Das lässt sich später ergänzen, ohne die Spec zu ändern.
